import { PixelIcon } from "@v2/assets";
import { MonoTitle } from "@v2/ui";

import { ICON_INLINE } from "./home-utils";
import { formatSynced, type HomeView } from "./home-view";

// Header strip of the D2 `lanes_` boards "Team view" and "Person view (me)" (ALY-185.2, BR-07).
// (toggle h 34 = nav-item-sm, 12.5 -> 12, 10.5 -> 11, 3 -> 2, 18 -> 20).

const TOGGLE_SEG =
  "inline-flex items-center justify-center gap-ay-6 rounded-ay-8 border-0 px-ay-12 font-mono text-ay-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ay-a";
// Phone (`toggle(view, w=358, h=38)` in the board): full width, segments share it and reach the 40 tap-target token.
const SEG_SIZE = { desktop: "h-ay-28", phone: "min-h-ay-40 flex-1" } as const;

interface ViewToggleProps {
  view: HomeView;
  onChange: (view: HomeView) => void;
  compact?: boolean;
}

function ViewToggle({ view, onChange, compact = false }: ViewToggleProps) {
  const seg = (id: HomeView, label: string, glyph: "team" | "user") => {
    const on = view === id;
    return (
      <button
        type="button"
        aria-pressed={on}
        onClick={() => onChange(id)}
        className={`${TOGGLE_SEG} ${compact ? SEG_SIZE.phone : SEG_SIZE.desktop} ${on ? "bg-ay-a font-bold text-ay-ai" : "bg-transparent font-medium text-ay-m"}`}
      >
        <PixelIcon name={glyph} size={ICON_INLINE} />
        {label}
      </button>
    );
  };
  return (
    <div
      role="group"
      aria-label="View"
      className={`inline-flex gap-ay-2 rounded-ay-12 border border-ay-b2 bg-ay-p p-ay-2 ${compact ? "w-full" : "h-ay-nav-item-sm shrink-0"}`}
    >
      {seg("team", "team", "team")}
      {seg("me", "me", "user")}
    </div>
  );
}

interface HomeViewHeaderProps {
  view: HomeView;
  onViewChange: (view: HomeView) => void;
  /** Client timestamp (ms) of the last successful query; nothing is drawn without one. */
  syncedAt?: number;
  teamName?: string;
  teamPrefix?: string;
  /** Phone (`m_head` in d2.py, the same text for both views, only the toggle moves): eyebrow and synced on one row, 4xl title, full-width toggle, no team chip. */
  compact?: boolean;
}

export function HomeViewHeader({ view, onViewChange, syncedAt, teamName, teamPrefix, compact }: HomeViewHeaderProps) {
  const me = view === "me";
  const synced = formatSynced(syncedAt);
  const dot = <span aria-hidden="true" className="h-ay-6 w-ay-6 rounded-ay-pill bg-ay-g" />;
  if (compact) {
    return (
      <header className="flex animate-ay-rise flex-col gap-ay-12 motion-reduce:animate-none">
        <div className="flex items-center gap-ay-10">
          <span className="font-mono text-ay-xs text-ay-a">$ allye / home</span>
          <span aria-hidden="true" className="flex-1" />
          {synced ? (
            <span className="inline-flex shrink-0 items-center gap-ay-6 font-mono text-ay-xs text-ay-m">
              {dot}
              {synced}
            </span>
          ) : null}
        </div>
        <MonoTitle size="4xl" cursor className="leading-none">
          pipeline
        </MonoTitle>
        <ViewToggle view={view} onChange={onViewChange} compact />
      </header>
    );
  }
  return (
    <header className="flex animate-ay-rise flex-wrap items-end gap-ay-20 motion-reduce:animate-none">
      <div className="flex min-w-0 flex-col gap-ay-8">
        <span className="font-mono text-ay-sm text-ay-a">{me ? "$ allye / home?view=me" : "$ allye / home"}</span>
        <MonoTitle size="5xl" cursor className="leading-none">
          {me ? "pipeline · me" : "pipeline"}
        </MonoTitle>
      </div>
      <span aria-hidden="true" className="flex-1" />
      <div className="flex items-center gap-ay-10">
        {synced ? (
          <span className="inline-flex shrink-0 items-center gap-ay-6 font-mono text-ay-xs text-ay-m">
            {dot}
            {synced}
          </span>
        ) : null}
        {teamName ? (
          <span className="inline-flex h-ay-nav-item-sm min-w-ay-0 shrink-0 items-center gap-ay-8 rounded-ay-12 border border-ay-b2 bg-ay-p px-ay-12 text-ay-sm text-ay-t2">
            <span
              aria-hidden="true"
              className="inline-flex h-ay-20 w-ay-20 items-center justify-center rounded-ay-4 bg-ay-as font-mono text-ay-2xs font-bold text-ay-a"
            >
              {teamName.trim().charAt(0).toUpperCase() || "?"}
            </span>
            <span className="truncate">{teamName}</span>
            {teamPrefix ? <span className="font-mono text-ay-xs text-ay-m">{teamPrefix}</span> : null}
          </span>
        ) : null}
        <ViewToggle view={view} onChange={onViewChange} />
      </div>
    </header>
  );
}
