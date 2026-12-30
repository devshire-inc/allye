import { PixelIcon } from "@v2/assets/icons/PixelIcon";
import { Pill, Popover, PopoverClose, PopoverContent, PopoverTrigger, type PillTone } from "@v2/ui";
import { useAuth } from "@/contexts/auth.context";
import type { TeamMembership } from "@/types/auth";
import { usePaletteStore } from "./palette-store";

// TeamSwitcher (ALY-71.5, AC-04, BR-04, BR-08). Prototype AppNav.dc.html team button and popover.
// Selecting a team calls the existing `switchTeam` only: cache reset, SSE reconnect and
// allye_current_team_id live inside it, and v1 has no redirect on switch, so there is no navigation here.
// Dropped from the prototype (no API): "Set as default", "Manage teams", the filter box.

const CHEVRON_ICON = 12;
const CHECK_ICON = 12;

const FOCUS =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a";

const ROLE_TONE: Record<string, PillTone> = {
  owner: "warn",
  admin: "blue",
  member: "green",
  viewer: "neutral",
};

const TILE =
  "flex h-ay-32 w-ay-32 shrink-0 items-center justify-center rounded-ay-8 bg-ay-as text-ay-sm font-bold text-ay-a";

function initialOf(name: string | undefined): string {
  return (name ?? "").trim().charAt(0).toUpperCase() || "?";
}

function TeamLabel({ team, extra }: { team: TeamMembership; extra?: string }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col text-left">
      <span className="truncate text-ay-md font-semibold text-ay-t">{team.name}</span>
      <span className="truncate font-mono text-ay-2xs text-ay-m">
        {team.prefix ? <span>{team.prefix}</span> : null}
        {extra ? <span>{team.prefix ? ` · ${extra}` : extra}</span> : null}
      </span>
    </span>
  );
}

export interface TeamSwitcherProps {
  collapsed?: boolean;
}

export function TeamSwitcher({ collapsed = false }: TeamSwitcherProps) {
  const { teams, currentTeamId, switchTeam } = useAuth();
  const { reset } = usePaletteStore();
  const current = teams.find((t) => t.id === currentTeamId);

  if (teams.length <= 1) {
    if (!current) return null;
    return (
      <div
        className={`flex min-h-ay-nav-team items-center gap-ay-10 rounded-ay-12 border border-ay-b bg-ay-r p-ay-4 ${
          collapsed ? "justify-center" : "px-ay-10"
        }`}
      >
        <span aria-hidden="true" className={TILE}>
          {initialOf(current.name)}
        </span>
        {collapsed ? null : <TeamLabel team={current} />}
      </div>
    );
  }

  const pick = (team: TeamMembership) => {
    if (team.id === currentTeamId) return;
    switchTeam(team.id);
    reset();
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Switch team"
          aria-haspopup="listbox"
          title={collapsed ? current?.name : undefined}
          className={`flex min-h-ay-nav-team w-full items-center gap-ay-10 rounded-ay-12 border border-ay-b bg-ay-r p-ay-4 data-[state=open]:border-ay-b2 data-[state=open]:bg-ay-as ${FOCUS} ${
            collapsed ? "justify-center" : "px-ay-10"
          }`}
        >
          <span aria-hidden="true" className={TILE}>
            {initialOf(current?.name)}
          </span>
          {collapsed ? null : (
            <>
              {current ? (
                <TeamLabel team={current} extra={`${teams.length} teams`} />
              ) : (
                <span className="flex-1 truncate text-left text-ay-md text-ay-m">Select team</span>
              )}
              <span aria-hidden="true" className="text-ay-m">
                <PixelIcon name="chevronsupdown" size={CHEVRON_ICON} />
              </span>
            </>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-ay-nav-pop flex-col gap-ay-2">
        <span className="px-ay-10 pb-ay-8 pt-ay-6 font-mono text-ay-2xs tracking-widest text-ay-m">// SWITCH TEAM</span>
        <div role="listbox" aria-label="Teams" className="flex flex-col gap-ay-2">
          {teams.map((team) => {
            const selected = team.id === currentTeamId;
            return (
              <PopoverClose asChild key={team.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => pick(team)}
                  className={`flex min-h-ay-nav-team w-full items-center gap-ay-10 rounded-ay-8 border px-ay-10 text-ay-md hover:bg-ay-p ${FOCUS} ${
                    selected ? "border-ay-b bg-ay-as" : "border-transparent"
                  }`}
                >
                  <span aria-hidden="true" className={TILE}>
                    {initialOf(team.name)}
                  </span>
                  <TeamLabel team={team} />
                  <Pill size="sm" tone={ROLE_TONE[team.role] ?? "neutral"}>
                    {team.role}
                  </Pill>
                  {selected ? (
                    <span aria-hidden="true" className="text-ay-a">
                      <PixelIcon name="check" size={CHECK_ICON} />
                    </span>
                  ) : null}
                </button>
              </PopoverClose>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
