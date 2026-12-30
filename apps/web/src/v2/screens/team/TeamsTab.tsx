import { useMemo, useState } from "react";

import { useCan } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import { Button, IconButton, Input, Pill, Skeleton } from "@v2/ui";

import { useIsMobile } from "@/hooks/use-mobile";
import { usePersistedState } from "@/hooks/use-persisted-state";
import type { TTeam } from "@/types/team";

import { useTeamActions } from "./hooks/use-team-actions";
import { useTeamsTab } from "./hooks/use-teams-tab";
import { TeamFormDialog } from "./TeamFormDialog";
import { TeamsGrid } from "./TeamsGrid";
import { filterTeams, TEAM_VIEW_KEY, type TeamView } from "./teams-utils";

const ICON = 12;

type FormState = { team: TTeam | null } | null;

/**
 * Teams tab (ALY-76.12, AC-01, T9, T19-T26, T36, TE7, TE8). Search by name, prefix or description, the
 * Active / All status toggle with its removable chip, grid or list (persisted under the v1 key), and create /
 * edit / delete gated by `team.*`. Prototype Team (cards with a prefix band) and M-Team.
 */
export function TeamsTab() {
  const mobile = useIsMobile();
  const api = useTeamsTab();
  const actions = useTeamActions(api);
  const canCreate = useCan("team.create");
  const canCreateMobile = useCan("team.create.mobile-action");
  const [search, setSearch] = useState("");
  const [storedView, setView] = usePersistedState<TeamView>(TEAM_VIEW_KEY, "grid");
  const view: TeamView = storedView === "list" ? "list" : "grid";
  const [form, setForm] = useState<FormState>(null);

  const visible = useMemo(() => filterTeams(api.teams, search), [api.teams, search]);

  if (api.loading) {
    return (
      <div role="status" aria-label="Loading teams" className="flex flex-col gap-ay-12">
        <Skeleton className="h-ay-52 w-full rounded-ay-16" />
        <Skeleton className="h-ay-52 w-full rounded-ay-16" />
      </div>
    );
  }

  const openCreate = () => setForm({ team: null });
  const statusLabel = `Status: ${api.showInactive ? "All" : "Active"}`;

  return (
    <div className="flex flex-col gap-ay-12">
      <div className="flex flex-wrap items-center gap-ay-8">
        <Input
          aria-label="Search teams"
          placeholder="Search teams by name or code…"
          value={search}
          size={mobile ? "md" : "sm"}
          wrapperClassName={mobile ? "min-w-0 flex-1" : "max-w-ay-search"}
          leading={<span aria-hidden="true" className="font-mono text-ay-a">&gt;</span>}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Button size="sm" variant="secondary" aria-pressed={!api.showInactive} onClick={() => api.setShowInactive(!api.showInactive)}>
          <PixelIcon name="filter" size={ICON} />
          {statusLabel}
        </Button>
        <div className="ml-auto flex items-center gap-ay-4" role="group" aria-label="View">
          <IconButton
            label="Grid view"
            size="sm"
            variant={view === "grid" ? "secondary" : "ghost"}
            aria-pressed={view === "grid"}
            icon={<PixelIcon name="grid" size={ICON} />}
            onClick={() => setView("grid")}
          />
          <IconButton
            label="List view"
            size="sm"
            variant={view === "list" ? "secondary" : "ghost"}
            aria-pressed={view === "list"}
            icon={<PixelIcon name="list" size={ICON} />}
            onClick={() => setView("list")}
          />
        </div>
        {mobile ? (
          <IconButton label="New team" icon={<PixelIcon name="plus" />} disabled={!canCreateMobile} onClick={canCreateMobile ? openCreate : undefined} />
        ) : canCreate ? (
          <Button onClick={openCreate}>New team</Button>
        ) : null}
      </div>

      {!api.showInactive || search ? (
        <div className="flex flex-wrap items-center gap-ay-8 text-ay-sm text-ay-m">
          {!api.showInactive ? <Pill size="sm" onRemove={() => api.setShowInactive(true)}>Status: Active</Pill> : null}
          <span className="ml-auto font-mono text-ay-xs">
            Showing {visible.length} of {api.teams.length} teams
          </span>
        </div>
      ) : null}

      <TeamsGrid teams={visible} view={view} actions={{ edit: (team) => setForm({ team }), remove: actions.remove }} />

      <TeamFormDialog open={form !== null} team={form?.team ?? null} api={api} onClose={() => setForm(null)} />
    </div>
  );
}
