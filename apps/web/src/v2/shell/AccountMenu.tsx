import { PixelIcon } from "@v2/assets/icons/PixelIcon";
import { useCan } from "@v2/access";
import { runGuarded } from "@v2/patterns/document/leave-registry";
import { ROUTE_PATTERNS } from "@v2/switch/route-ids";
import { Avatar, Popover, PopoverClose, PopoverContent, PopoverTrigger, useConfirm } from "@v2/ui";
import { useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "@/contexts/auth.context";
import { discordInviteUrl } from "@/lib/community-urls";
import { useOnlineStatus } from "./hooks/use-online-status";
import { OrganizationSwitcher } from "./OrganizationSwitcher";
import { paletteStore } from "./palette-store";

// AccountMenu (ALY-71.5, AC-05, BR-05). Settings and Organization navigate; Sign out confirms and then
// runs the existing `logout()` flow. Organization is gated only through the `user-menu.organization` gate.

const ITEM_ICON = 16;
const CHEVRON_ICON = 12;

const FOCUS =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a";
const ITEM =
  `flex min-h-ay-32 w-full items-center gap-ay-8 rounded-ay-8 px-ay-10 text-ay-md text-ay-t hover:bg-ay-p ${FOCUS}`;

const SETTINGS_PATH = ROUTE_PATTERNS.settings[0];
const ORGANIZATION_PATH = ROUTE_PATTERNS.organization[0];

export interface AccountActions {
  openSettings: () => void;
  openOrganization: () => void;
  signOut: () => void;
}

/** Settings, Organization and Sign out, shared by the account menu and the mobile More screen. */
export function useAccountActions(): AccountActions {
  const navigate = useNavigate();
  const confirm = useConfirm();
  const { logout } = useAuth();
  return {
    openSettings: () => void runGuarded(() => navigate(SETTINGS_PATH)),
    openOrganization: () => void runGuarded(() => navigate(ORGANIZATION_PATH)),
    signOut: () => {
      void confirm({
        title: "Sign out?",
        description: "You will be signed out of your account. Any unsaved changes may be lost.",
        confirmLabel: "Sign out",
        tone: "danger",
      }).then((ok) => {
        if (!ok) return;
        paletteStore.reset();
        logout();
      });
    },
  };
}

export interface AccountMenuProps {
  collapsed?: boolean;
}

/** Announces online/offline changes only (silent on mount). Rendered outside the trigger button. */
function usePresenceAnnouncement(online: boolean): string {
  const [message, setMessage] = useState("");
  const previous = useRef(online);
  useEffect(() => {
    if (previous.current === online) return;
    previous.current = online;
    setMessage(online ? "online" : "offline");
  }, [online]);
  return message;
}

export function AccountMenu({ collapsed = false }: AccountMenuProps) {
  const { user, tenant, teams, currentTeamId } = useAuth();
  const canOrganization = useCan("user-menu.organization");
  const { openSettings, openOrganization, signOut } = useAccountActions();
  const online = useOnlineStatus();
  const presence = online ? "online" : "offline";
  const announcement = usePresenceAnnouncement(online);
  const presenceId = useId();
  const discordUrl = discordInviteUrl();
  const name = user?.name || "User";
  const role = teams.find((t) => t.id === currentTeamId)?.role;
  const info = [tenant?.name, tenant?.plan?.name, role].filter(Boolean).join(" · ");

  return (
    <>
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Account menu"
          aria-haspopup="menu"
          aria-describedby={presenceId}
          className={`flex min-h-ay-nav-avatar w-full items-center gap-ay-10 rounded-ay-12 border border-transparent p-ay-4 text-left hover:bg-ay-r ${FOCUS} ${
            collapsed ? "justify-center" : ""
          }`}
        >
          <span className="relative flex shrink-0">
            <Avatar name={name} src={user?.avatar_url} size="lg" />
            <span
              aria-hidden="true"
              data-presence={presence}
              className={`absolute -bottom-px -right-px size-ay-8 rounded-ay-pill border-2 border-ay-p ${
                online ? "bg-ay-g" : "bg-ay-m"
              }`}
            />
          </span>
          {collapsed ? (
            <span id={presenceId} className="sr-only">
              {presence}
            </span>
          ) : (
            <>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-ay-sm font-semibold text-ay-t">{name}</span>
                <span id={presenceId} className="truncate font-mono text-ay-2xs text-ay-m">
                  {presence}
                </span>
              </span>
              <span aria-hidden="true" className="text-ay-m">
                <PixelIcon name="chevronup" size={CHEVRON_ICON} />
              </span>
            </>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="flex w-ay-nav-menu flex-col gap-ay-2">
        <div role="menu" aria-label="Account" className="flex flex-col gap-ay-2">
          <span className="mb-ay-4 flex flex-col gap-ay-2 border-b border-ay-b px-ay-10 pb-ay-10 pt-ay-8">
            <span className="text-ay-md font-semibold text-ay-t">{name}</span>
            {user?.email ? <span className="font-mono text-ay-2xs text-ay-m">{user.email}</span> : null}
            {info ? <span className="font-mono text-ay-2xs text-ay-m">{info}</span> : null}
          </span>
          <OrganizationSwitcher surface="menu" />
          <PopoverClose asChild>
            <button type="button" role="menuitem" className={ITEM} onClick={openSettings}>
              <PixelIcon name="settings" size={ITEM_ICON} />
              <span className="flex-1 text-left">Settings</span>
            </button>
          </PopoverClose>
          {canOrganization ? (
            <PopoverClose asChild>
              <button type="button" role="menuitem" className={ITEM} onClick={openOrganization}>
                <PixelIcon name="team" size={ITEM_ICON} />
                <span className="flex-1 text-left">Organization</span>
              </button>
            </PopoverClose>
          ) : null}
          {discordUrl ? (
            <PopoverClose asChild>
              <a href={discordUrl} target="_blank" rel="noopener noreferrer" role="menuitem" className={ITEM}>
                <PixelIcon name="externallink" size={ITEM_ICON} />
                <span className="flex-1 text-left">Community (Discord)</span>
              </a>
            </PopoverClose>
          ) : null}
          <PopoverClose asChild>
            <button type="button" role="menuitem" className={`${ITEM} text-ay-red`} onClick={signOut}>
              <PixelIcon name="logout" size={ITEM_ICON} />
              <span className="flex-1 text-left">Sign out</span>
            </button>
          </PopoverClose>
        </div>
      </PopoverContent>
    </Popover>
    <span role="status" className="sr-only">
      {announcement}
    </span>
    </>
  );
}
