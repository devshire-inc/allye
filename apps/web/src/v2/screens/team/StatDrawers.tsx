import { PixelIcon } from "@v2/assets";
import { useCan } from "@v2/access";
import {
  Avatar,
  Button,
  Pill,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@v2/ui";

import type { TAccessGroup, TTeam, TUser } from "@/types/team";

import type { StatCardId } from "./TeamStats";
import { isInvitePending, statusLabel, statusTone } from "./team-utils";

const ICON = 12;

interface StatDrawersProps {
  open: StatCardId | null;
  onClose: () => void;
  users: TUser[];
  teams: TTeam[];
  accessGroups: TAccessGroup[];
  onInvite: () => void;
  onEditUser: (user: TUser) => void;
  onResend: (user: TUser) => void;
  /** Teams and Access Groups drawers open the matching tab (their create and edit flows live there). */
  onOpenTab: (tab: "teams" | "access") => void;
}

const TITLES: Record<StatCardId, string> = {
  users: "Users",
  invites: "Pending Invites",
  teams: "Teams",
  groups: "Access Groups",
};

const ROW =
  "flex w-full items-center gap-ay-12 rounded-ay-12 border border-ay-b bg-ay-p p-ay-12 text-left text-ay-t";

/** Mobile stat-card drawers (T33): Users with Invite, Pending Invites with resend, Teams, Access Groups. */
export function StatDrawers({ open, onClose, users, teams, accessGroups, onInvite, onEditUser, onResend, onOpenTab }: StatDrawersProps) {
  const canCreate = useCan("team.create");
  const canUpdate = useCan("team.update");
  const pending = users.filter(isInvitePending);

  return (
    <Sheet open={open !== null} onOpenChange={(next) => !next && onClose()}>
      <SheetContent>
        {open ? (
          <>
            <SheetHeader>
              <SheetTitle>{TITLES[open]}</SheetTitle>
              <SheetDescription>{`${TITLES[open]} of this workspace.`}</SheetDescription>
            </SheetHeader>
            <div className="flex flex-col gap-ay-8">
              {open === "users" ? (
                <>
                  {canCreate ? (
                    <Button variant="secondary" onClick={onInvite}>
                      <PixelIcon name="plus" size={ICON} />
                      Invite User
                    </Button>
                  ) : null}
                  {users.map((user) => (
                    <button key={user.id} type="button" className={ROW} disabled={!canUpdate} onClick={() => onEditUser(user)}>
                      <Avatar name={user.name} src={user.avatarUrl} size="lg" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate font-semibold">{user.name}</span>
                        <span className="truncate font-mono text-ay-xs text-ay-m">{user.email}</span>
                      </span>
                      <Pill size="sm" tone={statusTone(user.status)}>
                        {statusLabel(user.status)}
                      </Pill>
                    </button>
                  ))}
                </>
              ) : null}
              {open === "invites" ? (
                pending.length === 0 ? (
                  <p className="m-ay-0 py-ay-24 text-center text-ay-md text-ay-m">No pending invites</p>
                ) : (
                  pending.map((user) => (
                    <div key={user.id} className={ROW}>
                      <Avatar name={user.name} src={user.avatarUrl} size="lg" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate font-semibold">{user.name}</span>
                        <span className="truncate font-mono text-ay-xs text-ay-m">{user.email}</span>
                      </span>
                      {canUpdate ? (
                        <Button size="sm" variant="secondary" aria-label={`Resend invite to ${user.name}`} onClick={() => onResend(user)}>
                          <PixelIcon name="mail" size={ICON} />
                          Resend
                        </Button>
                      ) : null}
                    </div>
                  ))
                )
              ) : null}
              {open === "teams"
                ? teams.map((team) => (
                    <button key={team.id} type="button" className={ROW} onClick={() => onOpenTab("teams")}>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate font-semibold">{team.name}</span>
                        {team.description ? <span className="truncate text-ay-xs text-ay-m">{team.description}</span> : null}
                      </span>
                      <PixelIcon name="chevronright" size={ICON} />
                    </button>
                  ))
                : null}
              {open === "groups"
                ? accessGroups.map((group) => (
                    <button key={group.id} type="button" className={ROW} onClick={() => onOpenTab("access")}>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate font-semibold">{group.name}</span>
                        {group.description ? <span className="truncate text-ay-xs text-ay-m">{group.description}</span> : null}
                      </span>
                      {group.is_default ? <Pill size="sm">Default</Pill> : null}
                      <PixelIcon name="chevronright" size={ICON} />
                    </button>
                  ))
                : null}
            </div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
