import { useMemo, useState } from "react";

import { PixelIcon } from "@v2/assets";
import { TeamsRoute, useCan } from "@v2/access";
import { Button, DotGrid, IconButton, MonoTitle, Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from "@v2/ui";

import { useIsMobile } from "@/hooks/use-mobile";
import { usePersistedState } from "@/hooks/use-persisted-state";
import type { TUser } from "@/types/team";

import { AccessGroupsTab } from "./AccessGroupsTab";
import { useTeamMembers } from "./hooks/use-team-members";
import { useUserActions } from "./hooks/use-user-actions";
import { StatDrawers } from "./StatDrawers";
import { TEAM_TAB_KEY, TEAM_USER_STATUS_KEY, type TeamTab } from "./team-utils";
import { TeamStats, type StatCardId } from "./TeamStats";
import { TeamsTab } from "./TeamsTab";
import { UserFormDialog } from "./UserFormDialog";
import { UsersTab } from "./UsersTab";

type FormState = { user: TUser | null } | null;

const TABS: { id: TeamTab; label: string }[] = [
  { id: "users", label: "Users" },
  { id: "teams", label: "Teams" },
  { id: "access", label: "Access Groups" },
];

/**
 * Team (ALY-76.2, AC-01, D-01, D-06; v1 `pages/Team.tsx`): header, four stat cards and the Users / Teams /
 * Access Groups tabs. The Users tab and the invite / edit form live here; the Teams and Access Groups bodies
 * are their own modules (ALY-76.12). One binary breakpoint, the shell's `useIsMobile`: desktop table layout
 * from 1024, below it the pills, cards and drawers of M-Team.
 */
export default function TeamScreen() {
  // Free plan (ALY-239): the Team area does not exist; redirect to Home before any data loads.
  return (
    <TeamsRoute>
      <TeamScreenBody />
    </TeamsRoute>
  );
}

function TeamScreenBody() {
  const mobile = useIsMobile();
  const members = useTeamMembers();
  const userActions = useUserActions(members);
  const canCreate = useCan("team.create");
  const canCreateMobile = useCan("team.create.mobile-action");
  const [storedTab, setTab] = usePersistedState<TeamTab>(TEAM_TAB_KEY, "users");
  // A stored value outside the known tabs (old or edited storage) falls back to the default.
  const tab: TeamTab = TABS.some((t) => t.id === storedTab) ? storedTab : "users";
  const [, setStatusFilter] = usePersistedState<string>(TEAM_USER_STATUS_KEY, "all");
  const [form, setForm] = useState<FormState>(null);
  const [drawer, setDrawer] = useState<StatCardId | null>(null);

  const { users, teams, accessGroups } = members;
  const stats = useMemo(
    () => ({
      totalUsers: users.length,
      activeUsers: users.filter((u) => u.status === "active").length,
      pendingUsers: users.filter((u) => u.status === "pending").length,
      totalTeams: teams.length,
      totalAccessGroups: accessGroups.length,
    }),
    [users, teams, accessGroups],
  );

  const gutter = mobile ? "px-ay-16 pb-ay-24 pt-ay-24" : "px-ay-40 pb-ay-dock-clear pt-ay-32";

  if (members.loading) {
    return (
      <section aria-label="Team Management" className={`flex min-h-full flex-col gap-ay-16 ${gutter}`}>
        <span className="font-mono text-ay-md text-ay-a">$ team / management</span>
        <MonoTitle size={mobile ? "4xl" : "5xl"} cursor className="lowercase leading-none">
          team
        </MonoTitle>
        <div role="status" aria-label="Loading team" className="flex flex-col gap-ay-12">
          <Skeleton className="h-ay-52 w-full rounded-ay-16" />
          <Skeleton className="h-ay-52 w-full rounded-ay-16" />
          <Skeleton className="h-ay-52 w-full rounded-ay-16" />
        </div>
      </section>
    );
  }

  const openInvite = () => setForm({ user: null });
  const selectStat = (id: StatCardId) => {
    if (mobile) {
      setDrawer(id);
      return;
    }
    if (id === "users") setTab("users");
    else if (id === "invites") {
      setTab("users");
      setStatusFilter("pending");
    } else setTab(id === "teams" ? "teams" : "access");
  };

  const tabCount: Record<TeamTab, number> = { users: users.length, teams: teams.length, access: accessGroups.length };
  const showInvite = tab === "users";

  return (
    <section
      aria-label="Team Management"
      className={`relative isolate flex min-h-full flex-col ${mobile ? "gap-ay-12" : "gap-ay-24"} ${gutter}`}
    >
      {mobile ? null : <DotGrid page className="-z-10" />}
      <header className="flex animate-ay-rise items-end gap-ay-16 motion-reduce:animate-none">
        <div className="flex min-w-0 flex-1 flex-col gap-ay-10">
          <span className={`font-mono text-ay-a ${mobile ? "text-ay-sm" : "text-ay-md"}`}>$ team / management</span>
          <MonoTitle size={mobile ? "4xl" : "5xl"} cursor className="lowercase leading-none">
            team
          </MonoTitle>
        </div>
        {mobile ? (
          showInvite ? (
            <IconButton
              label="Invite user"
              icon={<PixelIcon name="plus" />}
              disabled={!canCreateMobile}
              onClick={canCreateMobile ? openInvite : undefined}
            />
          ) : null
        ) : showInvite && canCreate ? (
          <Button onClick={openInvite}>Invite user</Button>
        ) : null}
      </header>

      <TeamStats stats={stats} compact={mobile} onSelect={selectStat} />

      <Tabs value={tab} onValueChange={(value) => setTab(value as TeamTab)} className="flex flex-col gap-ay-12">
        <TabsList variant={mobile ? "pill" : "segmented"} aria-label="Team sections" className={mobile ? "flex-wrap" : "self-start"}>
          {TABS.map((t) => (
            <TabsTrigger key={t.id} value={t.id}>
              {t.label}
              <span className="font-mono text-ay-xs opacity-75">{tabCount[t.id]}</span>
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="users">
          <UsersTab members={members} onOpenForm={(user) => setForm({ user })} />
        </TabsContent>
        <TabsContent value="teams">
          <TeamsTab />
        </TabsContent>
        <TabsContent value="access">
          <AccessGroupsTab />
        </TabsContent>
      </Tabs>

      <UserFormDialog open={form !== null} user={form?.user ?? null} members={members} onClose={() => setForm(null)} />

      {mobile ? (
        <StatDrawers
          open={drawer}
          onClose={() => setDrawer(null)}
          users={users}
          teams={teams}
          accessGroups={accessGroups}
          onInvite={() => {
            setDrawer(null);
            openInvite();
          }}
          onEditUser={(user) => {
            setDrawer(null);
            setForm({ user });
          }}
          onResend={(user) => void userActions.resend(user)}
          onOpenTab={(next) => {
            setDrawer(null);
            setTab(next);
          }}
        />
      ) : null}
    </section>
  );
}

