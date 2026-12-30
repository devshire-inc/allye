import { useMemo, useState } from "react";

import { PixelIcon } from "@v2/assets";
import {
  Avatar,
  Button,
  EmptyState,
  Field,
  IconButton,
  Input,
  List,
  Pill,
  Select,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@v2/ui";

import { useIsMobile } from "@/hooks/use-mobile";
import { usePersistedState } from "@/hooks/use-persisted-state";
import type { TUser } from "@/types/team";

import type { useTeamMembers } from "./hooks/use-team-members";
import { useUserActions } from "./hooks/use-user-actions";
import {
  filterUsers,
  lastActive,
  STATUS_FILTER_OPTIONS,
  statusLabel,
  statusTone,
  teamChips,
  TEAM_USER_STATUS_KEY,
  TEAM_USER_TEAM_KEY,
} from "./team-utils";
import { UserRowMenu } from "./UserRowMenu";

type Members = ReturnType<typeof useTeamMembers>;

export interface UsersTabProps {
  members: Pick<Members, "users" | "teams" | "setStatus" | "resendInvite" | "removeUser" | "resetMfa">;
  /** Opens the shared invite / edit form (owned by TeamScreen); null invites. */
  onOpenForm: (user: TUser | null) => void;
}

const ICON = 12;
// The user list is short in practice; rows are not virtualized below this count (the page scrolls, not the list).
const VIRTUALIZE_ABOVE = 1000;

function TeamChips({ user }: { user: TUser }) {
  const chips = teamChips(user);
  if (chips.length === 0) return <span className="text-ay-sm text-ay-m">—</span>;
  return (
    <span className="flex flex-wrap gap-ay-4">
      {chips.map((chip) => (
        <span key={chip.id} className="rounded-ay-8 border border-ay-b2 bg-ay-r px-ay-6 font-mono text-ay-2xs text-ay-t2">
          {chip.label}
        </span>
      ))}
    </span>
  );
}

function DesktopRow({ user }: { user: TUser }) {
  return (
    <div className="grid w-full grid-cols-12 items-center gap-ay-8">
      <span className="col-span-4 flex min-w-0 items-center gap-ay-12">
        <Avatar name={user.name} src={user.avatarUrl} size="lg" />
        <span className="flex min-w-0 flex-col">
          <span className="truncate font-semibold">{user.name}</span>
          <span className="truncate font-mono text-ay-xs text-ay-m">{user.email}</span>
        </span>
      </span>
      <span className="col-span-2">
        <Pill size="sm" tone={statusTone(user.status)}>
          {statusLabel(user.status)}
        </Pill>
      </span>
      <span className="col-span-2">
        <TeamChips user={user} />
      </span>
      <span className="col-span-2 truncate text-ay-t2">{user.accessGroup?.name || "—"}</span>
      <span className="col-span-2 truncate text-ay-sm text-ay-m">{lastActive(user)}</span>
    </div>
  );
}

function MobileRow({ user }: { user: TUser }) {
  return (
    <div className="flex w-full min-w-0 items-center gap-ay-12">
      <Avatar name={user.name} src={user.avatarUrl} size="lg" />
      <span className="flex min-w-0 flex-1 flex-col gap-ay-4">
        <span className="truncate font-semibold">{user.name}</span>
        <span className="flex min-w-0 items-center gap-ay-6">
          <Pill size="sm" tone={statusTone(user.status)}>
            {statusLabel(user.status)}
          </Pill>
          <span className="truncate text-ay-xs text-ay-m">{user.accessGroup?.name || "—"}</span>
        </span>
      </span>
    </div>
  );
}

/**
 * Users tab (ALY-76.2, AC-01, T6-T8, T10-T18, T33). Search (name or email), status and team filters persisted
 * under the v1 keys, the list with row actions gated by `team.*`, and on phone and tablet the cards with the
 * filter sheet. Prototype Team (desktop table) and M-Team (cards).
 */
export function UsersTab({ members, onOpenForm }: UsersTabProps) {
  const mobile = useIsMobile();
  const actions = useUserActions(members);
  const [search, setSearch] = useState("");
  const [storedStatus, setStatus] = usePersistedState<string>(TEAM_USER_STATUS_KEY, "all");
  // A stored status outside the known options falls back to "all".
  const status = STATUS_FILTER_OPTIONS.some((o) => o.value === storedStatus) ? storedStatus : "all";
  const [team, setTeam] = usePersistedState<string>(TEAM_USER_TEAM_KEY, "all");
  const [filterOpen, setFilterOpen] = useState(false);
  const [draft, setDraft] = useState({ status: "all", team: "all" });

  const visible = useMemo(() => filterUsers(members.users, search, status, team), [members.users, search, status, team]);
  const teamOptions = useMemo(
    () => [{ value: "all", label: "All Teams" }, ...members.teams.map((t) => ({ value: t.id, label: t.name }))],
    [members.teams],
  );
  const filterCount = (status !== "all" ? 1 : 0) + (team !== "all" ? 1 : 0);

  const rowActions = {
    edit: (user: TUser) => onOpenForm(user),
    resend: actions.resend,
    resetMfa: actions.resetMfa,
    changeStatus: actions.changeStatus,
    remove: actions.remove,
  };

  const openFilters = () => {
    setDraft({ status, team });
    setFilterOpen(true);
  };

  const searchInput = (
    <Input
      aria-label="Search users"
      placeholder="Search users..."
      value={search}
      size={mobile ? "md" : "sm"}
      wrapperClassName={mobile ? "flex-1" : "max-w-ay-search"}
      leading={<span aria-hidden="true" className="font-mono text-ay-a">&gt;</span>}
      onChange={(e) => setSearch(e.target.value)}
    />
  );

  return (
    <div className="flex flex-col gap-ay-12">
      {mobile ? (
        <div className="flex items-center gap-ay-8">
          {searchInput}
          <div className="relative">
            <IconButton label="Filters" variant="secondary" icon={<PixelIcon name="filter" />} onClick={openFilters} />
            {filterCount > 0 ? (
              <span
                aria-label={`${filterCount} active filters`}
                className="absolute -right-ay-4 -top-ay-4 flex h-ay-16 min-w-ay-16 items-center justify-center rounded-ay-pill bg-ay-a px-ay-4 font-mono text-ay-2xs font-bold text-ay-ai"
              >
                {filterCount}
              </span>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-ay-10">
          {searchInput}
          <Select
            size="sm"
            aria-label="Status"
            value={status}
            onValueChange={setStatus}
            options={STATUS_FILTER_OPTIONS}
            wrapperClassName="w-ay-listbox"
          />
          <Select size="sm" aria-label="Team" value={team} onValueChange={setTeam} options={teamOptions} wrapperClassName="w-ay-listbox" />
        </div>
      )}

      <section aria-label="Users" className="overflow-hidden rounded-ay-16 border border-ay-b bg-ay-p">
        {mobile ? null : (
          <div aria-hidden="true" className="flex items-center gap-ay-4 px-ay-16 py-ay-12 font-mono text-ay-xs text-ay-m">
            <div className="grid flex-1 grid-cols-12 gap-ay-8">
              <span className="col-span-4">user</span>
              <span className="col-span-2">status</span>
              <span className="col-span-2">teams</span>
              <span className="col-span-2">access group</span>
              <span className="col-span-2">last active</span>
            </div>
            <span className="w-ay-32" />
          </div>
        )}
        <List
          aria-label="Users list"
          rows={visible}
          getRowKey={(user) => user.id}
          rowHeight={52}
          virtualizeAbove={VIRTUALIZE_ABOVE}
          empty={<EmptyState title="No users found" className="m-ay-16" />}
          renderRow={(user) => (
            <UserRowMenu user={user} actions={rowActions}>
              {mobile ? <MobileRow user={user} /> : <DesktopRow user={user} />}
            </UserRowMenu>
          )}
        />
      </section>

      <Sheet open={filterOpen} onOpenChange={setFilterOpen}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>User Filters</SheetTitle>
            <SheetDescription>Filter the users by status and team.</SheetDescription>
          </SheetHeader>
          <div className="flex flex-col gap-ay-14">
            <Field label="Status">
              <Select value={draft.status} onValueChange={(v) => setDraft({ ...draft, status: v })} options={STATUS_FILTER_OPTIONS} />
            </Field>
            <Field label="Team">
              <Select value={draft.team} onValueChange={(v) => setDraft({ ...draft, team: v })} options={teamOptions} />
            </Field>
          </div>
          <SheetFooter>
            <Button
              variant="secondary"
              onClick={() => {
                setDraft({ status: "all", team: "all" });
                setStatus("all");
                setTeam("all");
              }}
            >
              <PixelIcon name="refresh" size={ICON} />
              Reset
            </Button>
            <Button
              onClick={() => {
                setStatus(draft.status);
                setTeam(draft.team);
                setFilterOpen(false);
              }}
            >
              Apply
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </div>
  );
}
