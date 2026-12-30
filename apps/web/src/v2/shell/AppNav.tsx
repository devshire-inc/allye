import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { AllyeLogo } from "@v2/assets";
import { PixelIcon } from "@v2/assets/icons/PixelIcon";
import { routeIdForPathname } from "@v2/switch/route-ids";
import { CommandBar, IconButton } from "@v2/ui";
import { navItemVariants } from "@v2/ui/current-item";
import { AccountMenu } from "./AccountMenu";
import { ConnectNavItem } from "./connect/ConnectNavItem";
import { usePaletteStore } from "./palette-store";
import { ProjectTree } from "./ProjectTree";
import { TeamSwitcher } from "./TeamSwitcher";
import { useShellNav } from "./nav-map";

// AppNav (ALY-71.3, AC-02, BR-01, BR-02, D-07, NFR-01). Prototype AppNav.dc.html: 232 wide / 68 icon rail,
// head (logo + collapse), team switcher, grouped items, project tree under Projects, command bar, account
// menu. Only the collapse persists. No width animation: the rail switches instantly (transform/opacity only).

export const NAV_COLLAPSED_KEY = "allye_v2_nav_collapsed";

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(NAV_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(value: boolean): void {
  try {
    window.localStorage.setItem(NAV_COLLAPSED_KEY, value ? "1" : "0");
  } catch {
    // Storage unavailable: the rail state just lasts for this session.
  }
}

const LOGO_SIZE = 28;
const TOGGLE_ICON = 14;
const ITEM_ICON = 16;

export function AppNav() {
  const { pathname } = useLocation();
  const groups = useShellNav();
  const { openPalette } = usePaletteStore();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const currentRoute = routeIdForPathname(pathname);

  const toggle = () => {
    writeCollapsed(!collapsed);
    setCollapsed(!collapsed);
  };

  return (
    <nav
      aria-label="Allye"
      data-collapsed={collapsed ? "true" : "false"}
      className={`flex h-full shrink-0 flex-col gap-ay-12 border-r border-ay-b bg-ay-p px-ay-12 py-ay-16 ${
        collapsed ? "w-ay-nav-rail" : "w-ay-nav"
      }`}
    >
      <div className={`flex items-center gap-ay-8 ${collapsed ? "flex-col" : ""}`}>
        <div className={`flex min-w-0 items-center ${collapsed ? "" : "flex-1"}`}>
          <AllyeLogo variant={collapsed ? "mark" : "lockup"} size={LOGO_SIZE} wordSize="lg" motion="idle" />
        </div>
        <IconButton
          size="sm"
          label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed}
          icon={<PixelIcon name={collapsed ? "panelleft" : "panelleftclose"} size={TOGGLE_ICON} />}
          onClick={toggle}
        />
      </div>

      <TeamSwitcher collapsed={collapsed} />

      <div className="flex min-h-0 flex-1 flex-col gap-ay-2 overflow-y-auto overflow-x-hidden">
        {groups.map((group) => (
          <section key={group.id} aria-label={group.label.replace("// ", "").toLowerCase()} className="flex flex-col gap-ay-2">
            {collapsed ? (
              <span aria-hidden="true" className="mx-ay-8 my-ay-10 block h-px bg-ay-b" />
            ) : (
              <span className="px-ay-10 pb-ay-6 pt-ay-14 font-mono text-ay-2xs tracking-widest text-ay-m">{group.label}</span>
            )}
            <ul className="flex flex-col gap-ay-2">
              {group.items.map((item) => {
                const current = item.currentFor.includes(currentRoute);
                return (
                  <li key={item.id} className="flex flex-col gap-ay-2">
                    <Link
                      to={item.path}
                      aria-label={item.title}
                      aria-current={current ? "page" : undefined}
                      title={collapsed ? item.title : undefined}
                      className={`flex h-ay-nav-item w-full items-center gap-ay-12 rounded-ay-8 text-ay-md ${
                        collapsed ? "justify-center px-ay-0" : "px-ay-10"
                      } ${navItemVariants({ current })}`}
                    >
                      <PixelIcon name={item.glyph} size={ITEM_ICON} />
                      {collapsed ? null : <span className="min-w-0 flex-1 truncate text-left">{item.title}</span>}
                    </Link>
                    {item.id === "projects" ? <ProjectTree collapsed={collapsed} /> : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>

      <div className="flex flex-col gap-ay-10 border-t border-ay-b pt-ay-12">
        <ConnectNavItem collapsed={collapsed} />
        {collapsed ? (
          <IconButton
            label="Search"
            aria-keyshortcuts="Control+K Meta+K"
            icon={<PixelIcon name="search" size={ITEM_ICON} />}
            onClick={openPalette}
          />
        ) : (
          <CommandBar onOpen={openPalette} />
        )}
        <AccountMenu collapsed={collapsed} />
      </div>
    </nav>
  );
}
