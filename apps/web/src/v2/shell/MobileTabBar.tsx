import { useCallback, useEffect, useId, useRef } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import type { GlyphName } from "@v2/assets/icons/glyphs";
import { PixelIcon } from "@v2/assets/icons/PixelIcon";
import { ROUTE_IDS, routeIdForPathname } from "@v2/switch/route-ids";
import { connectEntryState, connectStore, useConnectStore } from "./connect-store";
import { MoreScreen } from "./MoreScreen";
import { useShellNav } from "./nav-map";
import { paletteStore, usePaletteStore } from "./palette-store";

// MobileTabBar (ALY-71.13, AC-13, BR-11; ALY-188.3, AC-03). Prototype MTabBar.dc.html: five tabs Home, Todos,
// Projects, KB, More from the shell nav map (only the permitted ones; Todos takes the retired My Work slot and
// opens the todos route, so MoreScreen no longer lists it); More opens the MoreScreen over the page.
// Deviations: icon 18 -> 20 and pill height 30 -> 28 (token scales); bottom padding 26 -> 24.
// Connect (ALY-254.4, AC-27, D-15): while no agent is connected the More pill carries an aria-hidden warn dot (pulsing
// while waiting) and the state is read through aria-describedby from a visually hidden node outside the button.

const TAB_ICON = 20;

const FOCUS =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a";
const TAB = `flex flex-col items-center justify-center gap-ay-4 text-ay-xs transition-transform duration-ay-pop active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100 hover:text-ay-a ${FOCUS}`;
const PILL = "flex h-ay-28 w-ay-tabbar-item items-center justify-center rounded-ay-pill";

const TAB_LABELS: Record<string, string> = {
  dashboard: "Home",
  todos: "Todos",
  projects: "Projects",
  kb: "KB",
};
const TAB_IDS = Object.keys(TAB_LABELS);

// More is a history entry (ALY-178.1, AC-02): opening pushes the current URL with this location state, so
// the Back gesture pops it and any navigation (a tab, a destination) leaves it without extra state.
const MORE_STATE_KEY = "ayMoreOpen";

export function MobileTabBar() {
  const groups = useShellNav();
  const location = useLocation();
  const { pathname } = location;
  const navigate = useNavigate();
  const moreOpen = Boolean((location.state as Record<string, unknown> | null)?.[MORE_STATE_KEY]);
  // Only openMore creates this state, always on a pushed entry, so closing pops exactly that entry (also
  // after a reload, Forward or a Back that already left it), and Back never leaves the page.
  const openMore = useCallback(() => {
    navigate({ pathname: location.pathname, search: location.search }, { state: { [MORE_STATE_KEY]: true } });
  }, [navigate, location.pathname, location.search]);
  const closeMore = useCallback(() => navigate(-1), [navigate]);
  const routeId = routeIdForPathname(pathname);
  const connect = useConnectStore();
  const connectState = connectEntryState(connect);
  const connectNotice = connectState === "setup" ? "Connect agent, setup needed" : connectState === "waiting" ? "Connect agent, waiting for the first connection" : null;
  const connectNoticeId = useId();
  const navRef = useRef<HTMLElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);

  // Focus returns to the More tab when a palette opened from the Search row closes; palettes opened any other
  // way (Cmd/Ctrl+K, header) leave focus alone. Radix has no trigger to restore to, so it is done here.
  const { open: paletteOpen } = usePaletteStore();
  const fromSearch = useRef(false);
  useEffect(() => {
    if (paletteOpen || !fromSearch.current) return;
    fromSearch.current = false;
    const id = setTimeout(() => moreRef.current?.focus(), 0);
    return () => clearTimeout(id);
  }, [paletteOpen]);

  // While More is open: Escape closes it (focus back on the More tab) and the page behind (the siblings of
  // the tab bar other than the overlay) is inert, so keyboard and screen readers stay in More or the tabs.
  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // The connect dialog opened over More (or just handled this Escape) closes alone: More stays.
      if (event.defaultPrevented || connectStore.getState().open) return;
      closeMore();
      moreRef.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    const nav = navRef.current;
    const behind = nav?.parentElement
      ? [...nav.parentElement.children].filter((el) => el !== nav && !el.hasAttribute("data-more-screen") && !el.hasAttribute("inert"))
      : [];
    behind.forEach((el) => el.setAttribute("inert", ""));
    return () => {
      document.removeEventListener("keydown", onKey);
      behind.forEach((el) => el.removeAttribute("inert"));
    };
  }, [moreOpen, closeMore]);

  // Search row: close More, then open the palette; focus goes back to the More tab when it closes.
  const openSearch = () => {
    closeMore();
    fromSearch.current = true;
    paletteStore.openPalette();
  };

  const items = groups.flatMap((g) => g.items);
  const tabs = TAB_IDS.flatMap((id) => {
    const item = items.find((i) => i.id === id);
    return item ? [{ item, label: TAB_LABELS[id] }] : [];
  });
  const currentItem = items.find((i) => i.currentFor.includes(routeId));
  const currentTab = currentItem && TAB_IDS.includes(currentItem.id) ? currentItem.id : null;
  // A 404 highlights no tab (ALY-178.3, AC-05); every other non-tab destination keeps More current.
  const moreActive = moreOpen || (currentTab === null && routeId !== ROUTE_IDS.notFound);

  const tone = (on: boolean) => ({
    link: `${TAB} ${on ? "font-semibold text-ay-a" : "font-medium text-ay-m"}`,
    pill: `${PILL} transition-colors duration-ay-pop motion-reduce:transition-none ${on ? "bg-ay-as" : "bg-transparent"}`,
  });

  return (
    <>
      {moreOpen ? <MoreScreen onClose={closeMore} onSearch={openSearch} /> : null}
      <nav
        ref={navRef}
        aria-label="Tabs"
        className="relative z-20 grid h-ay-tabbar-safe shrink-0 grid-flow-col auto-cols-fr border-t border-ay-b bg-ay-p px-ay-6 pb-ay-tabbar-pad pt-ay-6"
      >
        {tabs.map(({ item, label }) => {
          const on = !moreOpen && currentTab === item.id;
          const t = tone(on);
          return (
            <Link
              key={item.id}
              to={item.path}
              aria-current={on ? "page" : undefined}
              className={t.link}
            >
              <span className={t.pill}>
                <PixelIcon name={item.glyph as GlyphName} size={TAB_ICON} />
              </span>
              {label}
            </Link>
          );
        })}
        <button
          ref={moreRef}
          type="button"
          aria-current={moreActive ? "page" : undefined}
          aria-expanded={moreOpen}
          aria-describedby={connectNotice ? connectNoticeId : undefined}
          className={tone(moreActive).link}
          onClick={moreOpen ? closeMore : openMore}
        >
          <span className={`relative ${tone(moreActive).pill}`}>
            <PixelIcon name="more" size={TAB_ICON} />
            {connectNotice ? (
              <span
                aria-hidden="true"
                className={`absolute right-ay-8 top-ay-2 h-ay-6 w-ay-6 rounded-ay-pill bg-ay-warn ${
                  connectState === "waiting" ? "animate-ay-pulse motion-reduce:animate-none" : ""
                }`}
              />
            ) : null}
          </span>
          More
        </button>
        {connectNotice ? (
          <span id={connectNoticeId} className="sr-only">
            {connectNotice}
          </span>
        ) : null}
      </nav>
    </>
  );
}
