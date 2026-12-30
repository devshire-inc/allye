import { PixelIcon } from "@v2/assets";
import { Button, DialogClose } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import type { ConnectStatus } from "@/hooks/use-connect-status";
import { isAgentKind } from "@/lib/agent-kinds";
import { landingUrl, type LandingDocsPath } from "@/lib/landing-url";
import { harnessGuide, type StepGroup } from "./harness-guides";
import { clientLabel, HARNESS_NAMES, summarizeGrants, type ConnectedSummary, type HarnessId } from "./match-harness";

// Status model and footer of the connect dialog (ALY-254.3, AC-16 to AC-20, D-08, D-19). One pure view model feeds
// the rail dots, the step marks, the status line and the MCP / HOOKS / LIVE signals, so the desktop footer and the
// phone cards cannot disagree. Loading and errors never claim a state (AC-20); only "connected" needs a grant.

type Tone = "a" | "warn" | "m";
const TEXT: Record<Tone, string> = { a: "text-ay-a", warn: "text-ay-warn", m: "text-ay-m" };
const DOT: Record<Tone, string> = { a: "bg-ay-a", warn: "bg-ay-warn", m: "bg-ay-m" };
export const PULSE = "animate-ay-pulse motion-reduce:animate-none";

const DOCS_ICON = 12 as const;
const NOT_THERE = "not available there yet";
const UNAVAILABLE = "status unavailable";
const CHECKING = "checking…";

export interface ConnectView {
  status: ConnectStatus;
  summary: ConnectedSummary;
  connected: boolean;
  /** Harness the user copied for while no grant exists; null once connected. */
  waitingFor: HarnessId | null;
  /** Tools with a paired device; each one counts only its own (ALY-353 BR-02). */
  paired: ReadonlySet<string>;
}

export function buildConnectView(status: ConnectStatus, waiting: HarnessId | null): ConnectView {
  const connected = status.grants.count > 0;
  return {
    status,
    summary: summarizeGrants(status.grants.activeGrants),
    connected,
    waitingFor: connected ? null : waiting,
    paired: new Set(status.hooks.devices.map((device) => device.clientKind)),
  };
}

export type HarnessDot = "connected" | "waiting" | "idle";

export function harnessDot(view: ConnectView, id: HarnessId): HarnessDot {
  if (view.summary.matched.includes(id)) return "connected";
  return view.waitingFor === id ? "waiting" : "idle";
}

export const DOT_STATE_TEXT: Record<HarnessDot, string> = { connected: "connected", waiting: "waiting", idle: "not set up" };

export function dotClass(state: HarnessDot): string {
  const tone: Tone = state === "connected" ? "a" : state === "waiting" ? "warn" : "m";
  return cn("h-ay-8 w-ay-8 shrink-0 rounded-ay-pill", state === "idle" ? "bg-ay-b2" : DOT[tone], state === "waiting" && PULSE);
}

export type StepMark = "done" | "live" | "idle";

/** AC-16 (waiting: install done, auth pulsing) and AC-17 (connected: matched harness checked, pair needs a credential). */
export function stepMark(view: ConnectView, harness: HarnessId, group: StepGroup): StepMark {
  if (view.summary.matched.includes(harness)) return group === "pair" && !view.paired.has(harness) ? "idle" : "done";
  if (view.waitingFor === harness) return group === "install" ? "done" : group === "auth" ? "live" : "idle";
  return "idle";
}

/** Relative time as the canvas writes it: "just now", "2m ago", "3h ago", "1d ago". */
export function ago(iso: string | null, now: number = Date.now()): string {
  const t = iso === null ? NaN : Date.parse(iso);
  if (Number.isNaN(t)) return "a while ago";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

export interface StatusLine {
  text: string;
  tone: Tone;
  pulse: boolean;
}

export function statusLine(view: ConnectView): StatusLine {
  const { grants } = view.status;
  if (grants.status === "error") return { text: "○ couldn't load connection status · retrying every 5s", tone: "m", pulse: false };
  if (grants.status === "pending") return { text: "○ checking connections…", tone: "m", pulse: false };
  if (view.connected) {
    const names = [...view.summary.matched.map((id) => HARNESS_NAMES[id]), ...view.summary.unmatched].join(", ");
    const count = grants.count;
    return { text: `● ${count} ${count === 1 ? "agent" : "agents"} connected · ${names}`, tone: "a", pulse: false };
  }
  if (view.waitingFor !== null) {
    return { text: "◌ waiting for the first connection… checking every 5s", tone: "warn", pulse: true };
  }
  return { text: "○ no agent connected yet", tone: "m", pulse: false };
}

export interface Signal {
  key: "MCP" | "HOOKS" | "LIVE";
  value: string;
  tone: Tone;
  pulse: boolean;
}

export function signals(view: ConnectView, harness: HarnessId): Signal[] {
  const { grants, hooks, live } = view.status;
  // Hooks and Live exist only for the tools that can be paired (ALY-353 BR-03).
  const kind = isAgentKind(harness) ? harness : null;

  let mcp: Omit<Signal, "key">;
  const newest = view.summary.newestByHarness[harness];
  if (grants.status === "error") mcp = { value: UNAVAILABLE, tone: "m", pulse: false };
  else if (grants.status === "pending") mcp = { value: CHECKING, tone: "m", pulse: false };
  else if (newest !== undefined) mcp = { value: `authorized · ${HARNESS_NAMES[harness]} · ${ago(newest)}`, tone: "a", pulse: false };
  else if (view.waitingFor !== null) mcp = { value: "waiting for OAuth approval…", tone: "warn", pulse: true };
  else mcp = { value: "not authorized yet", tone: "m", pulse: false };

  let hook: Omit<Signal, "key">;
  const device = hooks.devices.find((d) => d.clientKind === kind);
  if (kind === null) hook = { value: NOT_THERE, tone: "m", pulse: false };
  else if (hooks.status === "error") hook = { value: UNAVAILABLE, tone: "m", pulse: false };
  else if (hooks.status === "pending") hook = { value: CHECKING, tone: "m", pulse: false };
  else if (device !== undefined) {
    const seen = device.lastUsedAt === null ? "not seen yet" : `seen ${ago(device.lastUsedAt)}`;
    hook = { value: `paired · ${clientLabel(device.deviceName)} · ${seen}`, tone: "a", pulse: false };
  } else hook = { value: view.waitingFor !== null ? "not paired · optional" : "not paired", tone: "m", pulse: false };

  let liveSignal: Omit<Signal, "key">;
  const running = kind === null ? undefined : live.byKind[kind];
  if (kind === null) liveSignal = { value: NOT_THERE, tone: "m", pulse: false };
  else if (live.status === "error") liveSignal = { value: UNAVAILABLE, tone: "m", pulse: false };
  else if (live.status === "pending") liveSignal = { value: CHECKING, tone: "m", pulse: false };
  else if (running !== undefined) {
    const n = running.runningCount;
    const spec = running.newestRunningSpecKey === null ? "" : ` · ${running.newestRunningSpecKey}`;
    liveSignal = { value: `${n} ${n === 1 ? "session" : "sessions"} running${spec}`, tone: "a", pulse: false };
  } else liveSignal = { value: "no session yet", tone: "m", pulse: false };

  return [
    { key: "MCP", ...mcp },
    { key: "HOOKS", ...hook },
    { key: "LIVE", ...liveSignal },
  ];
}

/** The one polite live region of the dialog: the text changes in place, so it is announced once per change. */
export function ConnectStatusLine({ view, className }: { view: ConnectView; className?: string }) {
  const line = statusLine(view);
  return (
    <span
      role="status"
      aria-live="polite"
      data-part="connect-status"
      className={cn("font-mono text-ay-sm", TEXT[line.tone], line.pulse && PULSE, className)}
    >
      {line.text}
    </span>
  );
}

/** MCP / HOOKS / LIVE. `row` is the desktop footer (three columns), `stack` the phone card. */
export function ConnectSignals({ signals: items, layout }: { signals: Signal[]; layout: "row" | "stack" }) {
  return (
    <div className={layout === "row" ? "-mx-ay-16 flex" : "flex flex-col gap-ay-10"}>
      {items.map((signal) => (
        <div
          key={signal.key}
          className={cn("flex min-w-0 flex-col gap-ay-2", layout === "row" ? "flex-1 border-l border-ay-b px-ay-16" : "py-ay-2")}
        >
          <span data-part="signal-key" className="font-mono text-ay-2xs tracking-widest text-ay-m">
            {signal.key}
          </span>
          <span className={cn("flex items-center gap-ay-6 text-ay-md", TEXT[signal.tone], signal.pulse && PULSE)}>
            <span aria-hidden="true" className={cn("h-ay-8 w-ay-8 shrink-0 rounded-ay-pill", DOT[signal.tone])} />
            <span className="truncate">{signal.value}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

const isDocsPath = (path: string): path is LandingDocsPath => path.startsWith("/docs/");

/** Desktop footer: status line, Full docs, Done and the three signals. */
export function ConnectFooter({ view, harness }: { view: ConnectView; harness: HarnessId }) {
  const guide = harnessGuide(harness, "");
  return (
    <div className="flex flex-col gap-ay-12 border-t border-ay-b bg-ay-r px-ay-24 pb-ay-16 pt-ay-14">
      <div className="flex items-center gap-ay-10">
        <ConnectStatusLine view={view} />
        <span className="flex-1" />
        <a
          href={isDocsPath(guide.docsPath) ? landingUrl(guide.docsPath) : landingUrl("/")}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex h-ay-32 items-center gap-ay-6 rounded-ay-8 border border-ay-b2 px-ay-12 font-mono text-ay-sm text-ay-t2 hover:text-ay-t focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a"
        >
          <PixelIcon name="externallink" size={DOCS_ICON} />
          Full docs
        </a>
        <DialogClose asChild>
          <Button size="sm" className="font-mono font-bold">
            Done
          </Button>
        </DialogClose>
      </div>
      <ConnectSignals signals={signals(view, harness)} layout="row" />
    </div>
  );
}
