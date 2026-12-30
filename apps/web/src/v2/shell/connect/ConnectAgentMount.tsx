import { lazy, Suspense, useEffect, useMemo, useRef, type ComponentType, type LazyExoticComponent } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";

import { useAuth } from "@/contexts/auth.context";
import { useConnectGrants } from "@/hooks/use-connect-status";
import { useIsMobile } from "@/hooks/use-mobile";
import { Dialog, DialogCloseButton, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@v2/ui";
import { useConnectStore } from "../connect-store";
import { hasAutoOpened, markAutoOpened } from "./connect-prefs";
import { parseHarnessId } from "./match-harness";

// ConnectAgentMount (ALY-254.3, AC-23, AC-24, BR-07, BR-09, D-17, D-20): the AppShell seam of the connect dialog.
// It (1) publishes the grants query into the open store (the entry components read only the store), (2) opens the
// dialog from `?connect=<id>` and removes only that param when it closes, (3) auto-opens it once per user per device
// and (4) lazy-loads the dialog and its guide data on first open so neither is in the initial chunk. Closed, the only
// request is the grants query (mount and window focus); the 5 s polling lives in the dialog while it is mounted.
// Layer rule: this file, the store and the prefs never import harness-guides (the guide data stays in the chunk).

export const CONNECT_PARAM = "connect";

interface DialogChunk {
  default: ComponentType;
}

function ConnectUnavailable() {
  const { close } = useConnectStore();
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : close())}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>Connect agent</DialogTitle>
          <DialogDescription>Couldn&apos;t load the connect guide. Check your connection and open it again.</DialogDescription>
        </DialogHeader>
        <DialogCloseButton className="absolute right-ay-12 top-ay-12" />
      </DialogContent>
    </Dialog>
  );
}

// A chunk that fails to load (offline, a stale deploy) resolves to the fallback instead of throwing into the shell;
// the next open tries the chunk again (the Live motion chunk follows the same rule).
let chunkFailed = false;

function makeLazyDialog(): LazyExoticComponent<ComponentType> {
  return lazy(
    (): Promise<DialogChunk> =>
      import("./ConnectAgentDialog")
        .then((m) => ({ default: m.ConnectAgentDialog }))
        .catch(() => {
          chunkFailed = true;
          return { default: ConnectUnavailable };
        }),
  );
}

let LazyDialog = makeLazyDialog();

function dialogForOpen(): LazyExoticComponent<ComponentType> {
  if (chunkFailed) {
    chunkFailed = false;
    LazyDialog = makeLazyDialog();
  }
  return LazyDialog;
}

export function ConnectAgentMount() {
  const mobile = useIsMobile();
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const [params] = useSearchParams();
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const { open, openConnect, setGrants } = useConnectStore();
  const { status, count } = useConnectGrants({ polling: false });
  const raw = params.get(CONNECT_PARAM);

  useEffect(() => {
    setGrants({ status, count });
  }, [status, count, setGrants]);

  // Deep link: the id is untrusted input, so it goes through the whitelist (unknown -> Claude Code).
  useEffect(() => {
    if (raw !== null) openConnect({ harness: parseHarnessId(raw) });
  }, [raw, openConnect]);

  // Closing removes only `connect`, keeping the path, the hash and every other param (replace: no history entry).
  // setSearchParams would drop the hash, so the location is rebuilt whole.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open && raw !== null) {
      const next = new URLSearchParams(search);
      next.delete(CONNECT_PARAM);
      navigate({ pathname, search: next.toString(), hash }, { replace: true });
    }
    wasOpen.current = open;
  }, [open, raw, pathname, search, hash, navigate]);

  // Auto-open (BR-07): once per user per device, desktop only, after a successful read with no grant. The session
  // guard also covers a deep link or a manual open that came first and a storage that cannot keep the flag.
  const handled = useRef(false);
  useEffect(() => {
    if (handled.current) return;
    if (open || raw !== null) {
      handled.current = true;
      return;
    }
    if (mobile || userId === null || status !== "success") return;
    // Decided once per mount, on the first successful read: a later drop to 0 (revoke, tenant switch) never opens it.
    handled.current = true;
    if (count !== 0) return;
    if (hasAutoOpened(userId)) return;
    markAutoOpened(userId);
    openConnect();
  }, [open, raw, mobile, userId, status, count, openConnect]);

  const ConnectDialog = useMemo(() => (open ? dialogForOpen() : LazyDialog), [open]);
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <ConnectDialog />
    </Suspense>
  );
}
