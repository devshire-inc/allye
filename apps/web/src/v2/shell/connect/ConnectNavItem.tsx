import { PixelIcon } from "@v2/assets/icons/PixelIcon";
import { Badge } from "@v2/ui";
import { connectEntryState, useConnectStore, type ConnectEntryState } from "../connect-store";
import { SetupTag } from "./SetupTag";

// ConnectNavItem (ALY-254.4, AC-01, AC-02, AC-04, AC-05, AC-06, AC-07, BR-12, D-02, D-14): the always-visible connect
// entry in the AppNav bottom block, above the CommandBar. A <button>, not a NavEntry (nav-map entries are routes).
// Reads only the connect store (ConnectAgentMount publishes the grants there). Connected looks exactly like the other
// nav items plus the standard Badge count (D-02, not the canvas filled pill); setup and waiting are the canvas warn
// surfaces and tags; while the grants read is pending or failed it is a plain "Connect agent" (AC-06).

const ICON = 16;
const FOCUS =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a";
// The nav-item metrics and idle/hover tokens of the route items in AppNav.
const BASE = `relative flex w-full items-center gap-ay-12 rounded-ay-8 border text-ay-md ${FOCUS}`;
// Setup and waiting let the label wrap onto two lines next to the tag (canvas); connected and unknown stay one line (D-02).
const ONE_LINE = "h-ay-nav-item";
const WRAPPING = "min-h-ay-nav-item py-ay-4";
const IDLE = "border-transparent text-ay-t2 hover:bg-ay-r hover:text-ay-t";
const SURFACE: Record<ConnectEntryState, string> = {
  unknown: IDLE,
  connected: IDLE,
  setup: "border-transparent bg-ay-r font-semibold text-ay-t ring-1 ring-inset ring-ay-b2",
  waiting: "border-transparent bg-ay-ws font-semibold text-ay-t ring-1 ring-inset ring-ay-warn",
};

/** Accessible name of the rail form, which states the state (AC-05). */
function railName(state: ConnectEntryState, count: number): string {
  if (state === "connected") return `Agents, ${count} connected`;
  if (state === "setup") return "Connect agent, setup needed";
  if (state === "waiting") return "Connect agent, waiting for the first connection";
  return "Connect agent";
}

export function ConnectNavItem({ collapsed }: { collapsed: boolean }) {
  const store = useConnectStore();
  const state = connectEntryState(store);
  const count = store.grants.count;
  const connected = state === "connected";
  const notConnected = state === "setup" || state === "waiting";
  const open = (event: React.MouseEvent<HTMLButtonElement>) => store.openConnect({ opener: event.currentTarget });

  if (collapsed) {
    const name = railName(state, count);
    return (
      <button type="button" aria-label={name} title={name} onClick={open} className={`${BASE} ${ONE_LINE} justify-center px-ay-0 ${SURFACE[state]}`}>
        <PixelIcon name="plug" size={ICON} />
        {notConnected ? (
          <span
            aria-hidden="true"
            className={`absolute right-ay-8 top-ay-8 h-ay-6 w-ay-6 rounded-ay-pill bg-ay-warn ${
              state === "waiting" ? "animate-ay-pulse motion-reduce:animate-none" : ""
            }`}
          />
        ) : null}
      </button>
    );
  }

  return (
    <button type="button" onClick={open} className={`${BASE} ${notConnected ? WRAPPING : ONE_LINE} px-ay-10 ${SURFACE[state]}`}>
      <PixelIcon name="plug" size={ICON} />
      <span className={`min-w-0 flex-1 text-left ${notConnected ? "" : "truncate"}`}>{connected ? "Agents" : "Connect agent"}</span>
      {notConnected ? <SetupTag kind={state} /> : null}
      {connected ? <Badge variant="count" count={count} /> : null}
    </button>
  );
}
