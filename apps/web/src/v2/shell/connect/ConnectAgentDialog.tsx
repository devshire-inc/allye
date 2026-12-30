import { useMemo } from "react";
import { useLocation } from "react-router-dom";

import { useAuth } from "@/contexts/auth.context";
import { useConnectStatus } from "@/hooks/use-connect-status";
import { useIsMobile } from "@/hooks/use-mobile";
import { kbAbsoluteUrl } from "@/lib/kb-url";
import { PixelIcon } from "@v2/assets";
import { CopyButton, Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, IconButton } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { navItemVariants } from "@v2/ui/current-item";
import { useConnectStore } from "../connect-store";
import { ConnectGuide } from "./ConnectGuide";
import {
  buildConnectView,
  ConnectFooter,
  ConnectSignals,
  ConnectStatusLine,
  DOT_STATE_TEXT,
  dotClass,
  harnessDot,
  signals,
  type ConnectView,
} from "./ConnectStatusFooter";
import { harnessGuide } from "./harness-guides";
import { HARNESS_IDS, HARNESS_NAMES, type HarnessId } from "./match-harness";

// ConnectAgentDialog (ALY-254.3, AC-08 to AC-22, AC-28, AC-30, BR-10, D-17, D-20): the one connect-agent dialog,
// desktop `xl` (rail + guide + status footer) and phone `full` (chips + cards). It is a lazy chunk: ConnectAgentMount
// mounts it only while the store is open, so the 5 s polling of grants, hooks and Live lives exactly as long as the
// dialog.

/** Read at runtime (data-chunk) so minification keeps it: the build check looks for it in the chunk (NFR-04). */
export const CONNECT_DIALOG_CHUNK_MARKER = "__ALLYE_V2_CONNECT_DIALOG_CHUNK__";

const SUBTITLE = "Set up Allye in your agent and sign in.";
const FALLBACK_TENANT = "your organization";
const CLOSE_ICON = 12 as const;
const SETUP_ICON = 16 as const;
const FOCUS =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a";

function Title({ mobile }: { mobile: boolean }) {
  return (
    <DialogTitle className={mobile ? "leading-tight text-ay-2xl" : "leading-tight text-ay-3xl"}>
      connect_agent<span className="text-ay-a">_</span>
    </DialogTitle>
  );
}

function CloseButton({ mobile }: { mobile: boolean }) {
  return (
    <DialogClose asChild>
      <IconButton
        label="Close"
        icon={<PixelIcon name="close" size={CLOSE_ICON} />}
        className={cn(
          "shrink-0 border-ay-b text-ay-m",
          mobile
            ? "h-ay-connect-close-mobile w-ay-connect-close-mobile rounded-ay-12 coarse:h-ay-connect-close-mobile coarse:w-ay-connect-close-mobile"
            : "h-ay-32 w-ay-32 rounded-ay-8 coarse:h-ay-32 coarse:w-ay-32",
        )}
      />
    </DialogClose>
  );
}

function HarnessRail({ view, harness, onSelect }: { view: ConnectView; harness: HarnessId; onSelect: (id: HarnessId) => void }) {
  return (
    <div className="flex w-ay-connect-rail shrink-0 flex-col gap-ay-8 border-r border-ay-b px-ay-12 py-ay-8">
      {/* Only the list scrolls, so the server address below is never cut off (ALY-335 BR-07). The padding, undone by
          the negative margin, leaves room for the focus ring, which a scroll area would otherwise clip. */}
      <div className="hide-scrollbar -mx-ay-4 flex min-h-0 flex-1 flex-col gap-ay-4 overflow-y-auto px-ay-4 pb-ay-4">
        <span className="px-ay-6 pb-ay-6 font-mono text-ay-2xs tracking-widest text-ay-m">{"// YOUR HARNESS"}</span>
        {HARNESS_IDS.map((id) => {
          const selected = id === harness;
          const dot = harnessDot(view, id);
          return (
            <button
              key={id}
              type="button"
              aria-pressed={selected}
              onClick={() => onSelect(id)}
              className={cn(
                "flex w-full items-center gap-ay-10 rounded-ay-12 px-ay-10 py-ay-6 text-left",
                navItemVariants({ current: selected }),
              )}
            >
              <span aria-hidden="true" data-part="harness-dot" className={dotClass(dot)} />
              <span className="flex min-w-0 flex-1 flex-col gap-ay-2">
                <span className={cn("text-ay-md", selected ? "font-bold" : "font-medium")}>
                  {HARNESS_NAMES[id]}
                  <span className="sr-only">{`, ${DOT_STATE_TEXT[dot]}`}</span>
                </span>
                <span className="truncate font-mono text-ay-2xs text-ay-m">{harnessGuide(id, "").sub}</span>
              </span>
            </button>
          );
        })}
      </div>
      <span className="shrink-0 px-ay-6 font-mono text-ay-2xs text-ay-m">
        Server for every harness
        <br />
        <span className="text-ay-t2">mcp.allye.app/mcp</span>
      </span>
    </div>
  );
}

function HarnessChips({ view, harness, onSelect }: { view: ConnectView; harness: HarnessId; onSelect: (id: HarnessId) => void }) {
  return (
    <div className="hide-scrollbar flex gap-ay-6 overflow-x-auto px-ay-16 py-ay-12">
      {HARNESS_IDS.map((id) => {
        const selected = id === harness;
        const dot = harnessDot(view, id);
        return (
          <button
            key={id}
            type="button"
            aria-pressed={selected}
            onClick={() => onSelect(id)}
            className={cn(
              "inline-flex h-ay-32 shrink-0 items-center gap-ay-6 rounded-ay-pill border px-ay-12 font-mono text-ay-sm",
              selected ? "border-ay-a bg-ay-as text-ay-a" : "border-ay-b2 bg-ay-p text-ay-t",
              FOCUS,
            )}
          >
            <span aria-hidden="true" data-part="harness-dot" className={dotClass(dot)} />
            {HARNESS_NAMES[id]}
            <span className="sr-only">{`, ${DOT_STATE_TEXT[dot]}`}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Web URL of this page with `connect=<id>`: pathname + search only, on the web origin (HashRouter-safe). */
function useShareLink(harness: HarnessId): string | null {
  const { pathname, search } = useLocation();
  return useMemo(() => {
    const params = new URLSearchParams(search);
    params.set("connect", harness);
    const url = kbAbsoluteUrl(`${pathname}?${params.toString()}`);
    return /^https?:\/\//i.test(url) ? url : null;
  }, [pathname, search, harness]);
}

export function ConnectAgentDialog() {
  const mobile = useIsMobile();
  const { harness, waiting, close, selectHarness, markWaiting } = useConnectStore();
  const { tenant } = useAuth();
  const status = useConnectStatus({ polling: true });
  const link = useShareLink(harness);
  const view = buildConnectView(status, waiting);
  const tenantName = tenant?.name?.trim() || FALLBACK_TENANT;
  const guide = <ConnectGuide key={harness} harness={harness} tenantName={tenantName} view={view} onCopied={markWaiting} />;

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : close())}>
      <DialogContent
        size={mobile ? "full" : "xl"}
        padding="none"
        data-chunk={CONNECT_DIALOG_CHUNK_MARKER}
        className={cn("overflow-hidden", mobile && "bg-ay-bg")}
      >
        {mobile ? (
          <>
            <header className="flex items-start gap-ay-12 border-b border-ay-b px-ay-16 pb-ay-12 pt-ay-52">
              <div className="flex min-w-0 flex-1 flex-col gap-ay-4">
                <span className="font-mono text-ay-sm text-ay-a">$ connect / {HARNESS_NAMES[harness]}</span>
                <Title mobile />
                <DialogDescription className="sr-only">{SUBTITLE}</DialogDescription>
              </div>
              <CloseButton mobile />
            </header>
            <HarnessChips view={view} harness={harness} onSelect={selectHarness} />
            <div className="hide-scrollbar flex min-h-0 flex-1 flex-col gap-ay-14 overflow-auto px-ay-16 pb-ay-24">
              <div className="rounded-ay-12 border border-ay-b2 bg-ay-p px-ay-12 py-ay-10">
                <ConnectStatusLine view={view} />
              </div>
              <div className="flex items-center gap-ay-10 rounded-ay-12 border border-ay-b bg-ay-r px-ay-14 py-ay-12">
                <PixelIcon name="monitor" size={SETUP_ICON} className="text-ay-t2" />
                <span className="flex-1 text-ay-md text-ay-t2">Setup runs on the computer where your agent lives.</span>
                {link === null ? null : <CopyButton text={link} label="Copy link" visibleLabel="copy link" icon="link" onCopied={markWaiting} className="h-ay-32 px-ay-10 text-ay-a" />}
              </div>
              {guide}
              <div className="rounded-ay-12 border border-ay-b2 bg-ay-p px-ay-14 py-ay-12">
                <ConnectSignals signals={signals(view, harness)} layout="stack" />
              </div>
            </div>
          </>
        ) : (
          <>
            <header className="flex items-start gap-ay-16 border-b border-ay-b px-ay-24 pb-ay-16 pt-ay-20">
              <div className="flex min-w-0 flex-1 flex-col gap-ay-4">
                <span className="font-mono text-ay-sm text-ay-a">$ connect / {HARNESS_NAMES[harness]}</span>
                <Title mobile={false} />
                <DialogDescription className="text-ay-md text-ay-m">{SUBTITLE}</DialogDescription>
              </div>
              <CloseButton mobile={false} />
            </header>
            <div className="flex min-h-0 flex-1">
              <HarnessRail view={view} harness={harness} onSelect={selectHarness} />
              <div className="hide-scrollbar min-w-0 flex-1 overflow-auto px-ay-24 py-ay-16">{guide}</div>
            </div>
            <ConnectFooter view={view} harness={harness} />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
