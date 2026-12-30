import { useEffect, useRef, type MouseEvent } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { useIsMobile } from "@/hooks/use-mobile";
import { usePushSync } from "@/hooks/use-push-sync";
import { isElectron } from "@/lib/desktop";
import { bindKbAttachments } from "@/lib/kb-attachments";
import { getManagedImageResolver } from "@/lib/storage-images";
import { ManagedImagesProvider, type ManagedImages } from "@v2/patterns/editor/viewer/managed-images";
import { ConfirmProvider } from "@v2/ui";
import { routeIdForPathname } from "@v2/switch/route-ids";
import { AppNav } from "./AppNav";
import { CommandPalette } from "./CommandPalette";
import { ConnectAgentMount } from "./connect/ConnectAgentMount";
import { ContextMenu } from "./ContextMenu";
import { LiveRequestNotifier } from "./LiveRequestNotifier";
import { MobileTabBar } from "./MobileTabBar";
import { APP_TITLE, routeDocumentTitle } from "./nav-map";
import { RouteErrorBoundary } from "./RouteErrorBoundary";
import { TitleBar } from "./TitleBar";
import { UpdaterFlow } from "./UpdaterFlow";

const MAIN_ID = "main-content";
// Visible only while focused: the first Tab stop of the page (BR-01, AC-02).
const SKIP_LINK =
  "sr-only focus:not-sr-only focus:fixed focus:left-ay-12 focus:top-ay-12 focus:z-50 focus:rounded-ay-8 focus:border focus:border-ay-b2 focus:bg-ay-p focus:px-ay-12 focus:py-ay-8 focus:text-ay-md focus:text-ay-t " +
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a";

// The frame keeps its content clear of the notch and the rounded corners (ALY-272 AC-12, D-09). On a phone the tab bar
// absorbs the bottom inset itself (`ay-tabbar-safe`, `ay-tabbar-pad`); with no bar the frame takes it too.
// All four are 0 where the device reports no inset, so the frame is unchanged there.
const FRAME = "fixed inset-0 flex flex-col bg-ay-bg pl-ay-safe-left pr-ay-safe-right pt-ay-safe-top text-ay-t";
const FRAME_NO_TAB_BAR = `${FRAME} pb-ay-safe-bottom`;

// Managed images for every trusted viewer under the shell (ALY-220): a stable value whose resolver always asks the
// current per-session resolver, so a logout (which clears the resolvers) is honoured without remounting.
const MANAGED_IMAGES: ManagedImages = {
  resolver: { url: (id, options) => getManagedImageResolver().url(id, options) },
  bind: bindKbAttachments,
};

/**
 * The v2 layout route element (AC-01, BR-12): frames only v2 route groups. Order follows D-01: title
 * bar (Electron), menu, route outlet inside the route error boundary; tab bar below `md`;
 * one global palette. Mounted by VersionedLayout; it renders the `Outlet` itself.
 */
export function AppShell() {
  const { pathname } = useLocation();
  const mobile = useIsMobile();
  const electron = isElectron();
  usePushSync();
  const mainRef = useRef<HTMLElement>(null);
  const routeId = routeIdForPathname(pathname);
  useEffect(() => {
    document.title = routeDocumentTitle(routeId);
  }, [routeId]);
  // Leaving the shell (v1 layout, auth) restores the plain app title.
  useEffect(
    () => () => {
      document.title = APP_TITLE;
    },
    [],
  );
  // A hash href would navigate under the desktop HashRouter, so the link only moves focus.
  const skipToMain = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    mainRef.current?.focus();
  };
  return (
    <ConfirmProvider>
      <ManagedImagesProvider value={MANAGED_IMAGES}>
        <ContextMenu>
          <div className={mobile ? FRAME : FRAME_NO_TAB_BAR}>
            <a href={`#${MAIN_ID}`} className={SKIP_LINK} onClick={skipToMain}>
              Skip to main content
            </a>
            {electron ? <TitleBar /> : null}
            <div className="flex min-h-0 flex-1">
              {mobile ? null : <AppNav />}
              <div className="flex min-w-0 flex-1 flex-col">
                <main ref={mainRef} id={MAIN_ID} tabIndex={-1} className="min-h-0 flex-1 overflow-auto focus:outline-none">
                  <RouteErrorBoundary resetKey={pathname} routeId={routeId}>
                    <Outlet />
                  </RouteErrorBoundary>
                </main>
                {mobile ? <MobileTabBar /> : null}
              </div>
            </div>
            <CommandPalette />
            <ConnectAgentMount />
            {electron ? <UpdaterFlow /> : null}
            {electron ? <LiveRequestNotifier /> : null}
          </div>
        </ContextMenu>
      </ManagedImagesProvider>
    </ConfirmProvider>
  );
}
