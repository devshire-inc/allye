import type { ReactNode } from "react";

import { useCan } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import { Card, EmptyState, RowMenu, type RowMenuEntry } from "@v2/ui";

import { useIsMobile } from "@/hooks/use-mobile";
import type { TTeam } from "@/types/team";

import { memberCountLabel } from "./hooks/use-teams-tab";
import { isTeamInactive, nextTeamId, teamBand, type TeamView } from "./teams-utils";

const ICON = 12;
const EMPTY_ICON = 40;

export interface TeamRowActions {
  edit: (team: TTeam) => void;
  remove: (team: TTeam) => void | Promise<void>;
}

interface TeamMenuProps {
  team: TTeam;
  actions: TeamRowActions;
  children?: ReactNode;
  className?: string;
}

/**
 * Menu of a team (T22, T24, T26, T36): ⋯ and right-click (on `children`, the card header or row) share one description, gated by `team.teams.update`
 * and `team.teams.delete` (both need an active team). Without either entry (inactive team, or neither
 * permission) nothing but the content renders: no empty menu, no trigger.
 */
function TeamMenu({ team, actions, children, className }: TeamMenuProps) {
  const ctx = { teamStatus: isTeamInactive(team) ? ("inactive" as const) : ("active" as const) };
  const canEdit = useCan("team.teams.update", ctx);
  const canDelete = useCan("team.teams.delete", ctx);
  if (!canEdit && !canDelete) return <>{children}</>;
  const items: RowMenuEntry[] = [];
  if (canEdit) items.push({ id: "edit", label: "Edit team", icon: <PixelIcon name="edit" size={ICON} />, onSelect: () => actions.edit(team) });
  if (canEdit && canDelete) items.push({ type: "separator" });
  if (canDelete) {
    items.push({ id: "delete", label: "Delete team", danger: true, icon: <PixelIcon name="trash" size={ICON} />, onSelect: () => void actions.remove(team) });
  }
  return (
    <RowMenu items={items} label={`Actions for ${team.name}`} className={className}>
      {children}
    </RowMenu>
  );
}

function TeamCard({ team, actions }: { team: TTeam; actions: TeamRowActions }) {
  const inactive = isTeamInactive(team);
  return (
    <Card padding="0" gap="0" className={`animate-ay-rise overflow-hidden motion-reduce:animate-none ${inactive ? "opacity-70" : ""}`}>
      <div className={`flex items-end justify-between px-ay-16 py-ay-14 ${teamBand(team)}`}>
        <span className="font-mono text-ay-2xl font-bold">{team.prefix}</span>
        {memberCountLabel(team) ? <span className="font-mono text-ay-xs">{memberCountLabel(team)}</span> : null}
      </div>
      <div className="flex flex-col gap-ay-8 px-ay-16 pb-ay-16 pt-ay-14">
        <TeamMenu team={team} actions={actions} className="w-full items-center gap-ay-8">
          <div className="flex min-w-0 items-center gap-ay-8">
            <span className="min-w-0 truncate text-ay-lg font-bold text-ay-t">{team.name}</span>
            {inactive ? <span className="rounded-ay-pill border border-ay-b2 bg-ay-r px-ay-8 text-ay-2xs uppercase text-ay-m">Inactive</span> : null}
          </div>
        </TeamMenu>
        {team.description ? (
          <p className="m-ay-0 line-clamp-2 text-ay-md text-ay-t2">{team.description}</p>
        ) : (
          <p className="m-ay-0 text-ay-md italic text-ay-m">No description provided.</p>
        )}
        <div className="flex items-center justify-end font-mono text-ay-sm text-ay-m">
          <span>
            Next ID <span className="text-ay-t2">{nextTeamId(team)}</span>
          </span>
        </div>
      </div>
    </Card>
  );
}

function TeamListRow({ team, actions, mobile }: { team: TTeam; actions: TeamRowActions; mobile: boolean }) {
  const inactive = isTeamInactive(team);
  const chip = `rounded-ay-8 px-ay-8 py-ay-2 text-center font-mono text-ay-xs font-bold ${teamBand(team)}`;
  return (
    <li className={`flex items-center gap-ay-8 border-b border-ay-b px-ay-16 py-ay-12 last:border-b-0 ${inactive ? "opacity-70" : ""}`}>
      <TeamMenu team={team} actions={actions} className="w-full">
        <div className="grid min-w-0 flex-1 grid-cols-12 items-center gap-ay-8">
          <span className={`${mobile ? "col-span-3" : "col-span-2"}`}>
            <span className={`inline-block ${chip}`}>{team.prefix}</span>
          </span>
          <span className={`flex min-w-0 items-center gap-ay-8 ${mobile ? "col-span-9" : "col-span-3"}`}>
            <span className="truncate font-semibold">{team.name}</span>
            {inactive ? <span className="rounded-ay-pill border border-ay-b2 bg-ay-r px-ay-8 text-ay-2xs uppercase text-ay-m">Inactive</span> : null}
          </span>
          {mobile ? null : (
            <span className="col-span-3 truncate text-ay-md text-ay-m">{team.description || "No description provided."}</span>
          )}
          <span className={`text-ay-md text-ay-t2 ${mobile ? "col-span-6" : "col-span-2"}`}>{memberCountLabel(team)}</span>
          <span className={`font-mono text-ay-sm text-ay-t2 ${mobile ? "col-span-6" : "col-span-2"}`}>{nextTeamId(team)}</span>
        </div>
      </TeamMenu>
    </li>
  );
}

export interface TeamsGridProps {
  teams: TTeam[];
  view: TeamView;
  actions: TeamRowActions;
}

/** Teams as cards or rows (prototype Team: three-column grid of cards with a prefix band; list of rows). */
export function TeamsGrid({ teams, view, actions }: TeamsGridProps) {
  const mobile = useIsMobile();
  if (teams.length === 0) {
    return (
      <EmptyState
        icon={<PixelIcon name="team" size={EMPTY_ICON} />}
        title="No teams yet"
        description="Create your first team to organize members"
      />
    );
  }
  if (view === "list") {
    return (
      <ul aria-label="Teams list" className="m-ay-0 list-none overflow-hidden rounded-ay-16 border border-ay-b bg-ay-p p-ay-0">
        {teams.map((team) => (
          <TeamListRow key={team.id} team={team} actions={actions} mobile={mobile} />
        ))}
      </ul>
    );
  }
  return (
    <div role="list" aria-label="Teams grid" className={`grid gap-ay-14 ${mobile ? "grid-cols-1" : "grid-cols-3"}`}>
      {teams.map((team) => (
        <div role="listitem" key={team.id}>
          <TeamCard team={team} actions={actions} />
        </div>
      ))}
    </div>
  );
}
