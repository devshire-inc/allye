import { useEffect, useRef, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { PixelIcon } from "@v2/assets/icons/PixelIcon";
import type { GlyphName } from "@v2/assets/icons/glyphs";
import { useCan } from "@v2/access";
import { Avatar, Badge, IconButton } from "@v2/ui";
import { useAuth } from "@/contexts/auth.context";
import { discordInviteUrl } from "@/lib/community-urls";
import { useAccountActions } from "./AccountMenu";
import { InstallSheet } from "./install/InstallSheet";
import { useInstallAction } from "./install/useInstallAction";
import { connectEntryState, useConnectStore, type ConnectEntryState } from "./connect-store";
import { SetupTag } from "./connect/SetupTag";
import { usePaletteStore } from "./palette-store";
import { useShellNav } from "./nav-map";
import { OrganizationSwitcher } from "./OrganizationSwitcher";
import { TeamSwitcher } from "./TeamSwitcher";

// MoreScreen (ALY-71.13, AC-13, BR-11). Prototype MApp.dc.html "More": mono `more_` title, team and user
// card, the destinations that are not tabs (same nav map and permissions as the desktop nav), and the
// account actions. Organization follows the route gate (route.organization, the same organization:manage
// permission as the desktop user menu entry; ALY-178.1). A close button returns to the previous tab.
// Dropped (no data/API support): destination counts, Appearance rows.
// Install app row (ALY-272.8, AC-18, D-10): in the Account group after Settings, only in the install states `prompt` and
// `ios`; it presses through the same hook as the Settings > Devices control, and the iOS sheet is rendered here.
// Organizations (ALY-331, AC-08): above the team, only for a person with two or more.
// Connect card (ALY-254.4, AC-26, D-02, D-15): directly below the title, a button (not a link) that opens the guide over More.

const ROW_ICON = 20;
const CONNECT_ICON = 20;
const CHEVRON_ICON = 12;
const TAB_IDS = ["dashboard", "todos", "projects", "kb"];

const FOCUS =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a";
const ROW = `flex min-h-ay-mobile-row w-full items-center gap-ay-12 border-b border-ay-b px-ay-14 text-left text-ay-base last:border-b-0 active:bg-ay-r ${FOCUS}`;
const GROUP = "overflow-hidden rounded-ay-16 border border-ay-b bg-ay-p";
// Card surfaces by state (CaA-Phone): setup on the item surface, waiting tinted; connected is a plain card (D-02).
const CONNECT_SURFACE: Record<ConnectEntryState, string> = {
  unknown: "border border-ay-b bg-ay-p",
  connected: "border border-ay-b bg-ay-p",
  setup: "border border-transparent bg-ay-r ring-1 ring-inset ring-ay-b2",
  waiting: "border border-transparent bg-ay-ws ring-1 ring-inset ring-ay-warn",
};
const LABEL = "px-ay-4 pt-ay-6 font-mono text-ay-xs text-ay-m";

export interface MoreScreenProps {
  /** Called after a destination or account action is chosen (the tab bar closes the screen). */
  onNavigate?: () => void;
  /** Close control (and Escape): the tab bar dismisses More and returns to the previous tab. */
  onClose?: () => void;
  /** Search row action (the tab bar closes More, parks focus on the More tab and opens the palette). */
  onSearch?: () => void;
}

function Row({ glyph, label, tone = "text-ay-t" }: { glyph: GlyphName; label: string; tone?: string }): ReactNode {
  return (
    <>
      <span className={`flex w-ay-24 justify-center ${tone === "text-ay-t" ? "text-ay-a" : tone}`}>
        <PixelIcon name={glyph} size={ROW_ICON} />
      </span>
      <span className={`flex-1 ${tone}`}>{label}</span>
      <span aria-hidden="true" className="text-ay-m">
        <PixelIcon name="chevronright" size={CHEVRON_ICON} />
      </span>
    </>
  );
}

export function MoreScreen({ onNavigate, onClose, onSearch }: MoreScreenProps) {
  const groups = useShellNav();
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => titleRef.current?.focus(), []);
  const { user, tenant, teams, currentTeamId } = useAuth();
  const canOrganization = useCan("route.organization");
  const { openSettings, openOrganization, signOut } = useAccountActions();
  const { openPalette } = usePaletteStore();
  const connect = useConnectStore();
  const install = useInstallAction();
  const connectState = connectEntryState(connect);
  const connected = connectState === "connected";
  const search = () => {
    if (onSearch) return onSearch();
    onNavigate?.();
    openPalette();
  };
  const done = (action: () => void) => () => {
    action();
    onNavigate?.();
  };

  const remaining = groups
    .map((g) => ({ ...g, items: g.items.filter((i) => !TAB_IDS.includes(i.id)) }))
    .filter((g) => g.items.length > 0);
  const discordUrl = discordInviteUrl();
  const name = user?.name || "User";
  const role = teams.find((t) => t.id === currentTeamId)?.role;
  const info = [tenant?.name, role].filter(Boolean).join(" · ");

  return (
    <section
      aria-label="More"
      data-more-screen=""
      className="fixed left-ay-safe-left right-ay-safe-right top-ay-safe-top bottom-ay-tabbar-safe z-10 overflow-y-auto bg-ay-bg text-ay-t animate-ay-rise motion-reduce:animate-none"
    >
      <div className="flex flex-col gap-ay-14 px-ay-16 pb-ay-40 pt-ay-24">
        <div className="flex items-center justify-between gap-ay-12">
          <h1 ref={titleRef} tabIndex={-1} className="font-mono text-ay-4xl font-bold outline-none">
            more<span className="text-ay-a">_</span>
          </h1>
          {onClose ? (
            <IconButton label="Close More" variant="secondary" icon={<PixelIcon name="close" size={ROW_ICON} />} onClick={onClose} />
          ) : null}
        </div>
        <button
          type="button"
          onClick={(event) => connect.openConnect({ opener: event.currentTarget })}
          className={`flex w-full items-center gap-ay-12 rounded-ay-16 p-ay-14 text-left text-ay-t ${FOCUS} ${CONNECT_SURFACE[connectState]}`}
        >
          <span className={connected ? "text-ay-t2" : "text-ay-a"}>
            <PixelIcon name="plug" size={CONNECT_ICON} />
          </span>
          <span className="min-w-0 flex-1 truncate text-ay-base font-semibold">{connected ? "Agents" : "Connect agent"}</span>
          {connectState === "setup" || connectState === "waiting" ? <SetupTag kind={connectState} /> : null}
          {connected ? <Badge variant="count" count={connect.grants.count} /> : null}
        </button>
        <div className={GROUP}>
          <button type="button" className={ROW} onClick={search}>
            <Row glyph="search" label="Search" />
          </button>
        </div>
        <OrganizationSwitcher surface="screen" />
        <TeamSwitcher collapsed={false} />
        <button
          type="button"
          onClick={done(openSettings)}
          aria-label={`Account settings, ${name}`}
          className={`flex items-center gap-ay-12 rounded-ay-16 border border-ay-b bg-ay-p p-ay-14 text-left ${FOCUS}`}
        >
          <Avatar name={name} src={user?.avatar_url} size="lg" />
          <span className="flex min-w-0 flex-1 flex-col gap-ay-2">
            <span className="truncate font-bold">{name}</span>
            {info ? <span className="truncate font-mono text-ay-xs text-ay-m">{info}</span> : null}
          </span>
          <span aria-hidden="true" className="text-ay-m">
            <PixelIcon name="chevronright" size={CHEVRON_ICON} />
          </span>
        </button>
        {remaining.map((group) => (
          <div key={group.id} className="flex flex-col gap-ay-6">
            <span className={LABEL}>{group.label}</span>
            <div className={GROUP} role="group" aria-label={group.label}>
              {group.items.map((item) => (
                <Link key={item.id} to={item.path} className={ROW} onClick={() => onNavigate?.()}>
                  <Row glyph={item.glyph} label={item.title} />
                </Link>
              ))}
            </div>
          </div>
        ))}
        <div className="flex flex-col gap-ay-6">
          <span className={LABEL}>// ACCOUNT</span>
          <div className={GROUP} role="group" aria-label="Account">
            <button type="button" className={ROW} onClick={done(openSettings)}>
              <Row glyph="settings" label="Settings" />
            </button>
            {install.visible ? (
              <button
                type="button"
                className={ROW}
                aria-busy={install.pending || undefined}
                onClick={(event) => install.onPress(event)}
              >
                <Row glyph="download" label="Install app" />
              </button>
            ) : null}
            {canOrganization ? (
              <button type="button" className={ROW} onClick={done(openOrganization)}>
                <Row glyph="team" label="Organization" />
              </button>
            ) : null}
            {discordUrl ? (
              <a href={discordUrl} target="_blank" rel="noopener noreferrer" className={ROW} onClick={() => onNavigate?.()}>
                <Row glyph="externallink" label="Community (Discord)" />
              </a>
            ) : null}
            <button
              type="button"
              className={ROW}
              onClick={() => {
                // Sign out only opens a confirmation (no navigation): close More so Cancel returns to the page.
                signOut();
                onClose?.();
              }}
            >
              <Row glyph="logout" label="Sign out" tone="text-ay-red" />
            </button>
          </div>
        </div>
      </div>
      <InstallSheet {...install.sheetProps} />
    </section>
  );
}
