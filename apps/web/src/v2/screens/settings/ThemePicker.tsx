import type { CSSProperties } from "react";

import { THEME_IDS, THEME_TOKENS, THEMES, type ThemeId } from "@v2/tokens";

import { PanelLabel } from "./settings-ui";

const cn = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" ");

const DARK_IDS = THEME_IDS.filter((id) => !THEMES[id].light);
const LIGHT_IDS = THEME_IDS.filter((id) => THEMES[id].light);

/** Each swatch paints with the theme's own tokens, read at runtime from the generated registry. */
function bg(color: string): CSSProperties {
  return { background: color };
}

function Preview({ id, mobile }: { id: ThemeId; mobile: boolean }) {
  const t = THEME_TOKENS[id];
  if (mobile) {
    // M-Settings: bg and panel stripes, then an accent/green split.
    return (
      <span aria-hidden className="flex h-ay-cover-bar-mobile">
        <span className="flex-1" style={bg(t.bg)} />
        <span className="flex-1" style={bg(t.p)} />
        <span className="flex-1" style={{ background: `linear-gradient(90deg, ${t.a} 50%, ${t.g} 50%)` }} />
      </span>
    );
  }
  // Themes board: mini app (sidebar + title + two cards + chips) in that theme.
  return (
    <span aria-hidden className="flex h-ay-cover" style={bg(t.bg)}>
      <span
        className="flex w-ay-40 flex-col gap-ay-4 border-r p-ay-6"
        style={{ background: t.p, borderColor: t.b }}
      >
        <span className="h-ay-8 w-ay-8 rounded-ay-4" style={bg(t.a)} />
        <span className="h-ay-4 rounded-ay-4 border" style={{ background: t.as, borderColor: t.a }} />
        <span className="h-ay-2 w-3/4 rounded-ay-4" style={bg(t.b2)} />
        <span className="h-ay-2 w-3/4 rounded-ay-4" style={bg(t.b2)} />
      </span>
      <span className="flex flex-1 flex-col gap-ay-6 p-ay-8">
        <span className="h-ay-6 w-3/5 rounded-ay-4" style={bg(t.t)} />
        <span className="flex gap-ay-6">
          <span className="flex h-ay-16 flex-1 items-end rounded-ay-4 border p-ay-4" style={{ background: t.r, borderColor: t.b }}>
            <span className="h-ay-2 w-4/5" style={bg(t.a)} />
          </span>
          <span className="flex h-ay-16 flex-1 items-end rounded-ay-4 border p-ay-4" style={{ background: t.r, borderColor: t.b }}>
            <span className="h-ay-2 w-1/2" style={bg(t.g)} />
          </span>
        </span>
        <span className="flex gap-ay-4">
          <span className="h-ay-4 w-ay-14 rounded-ay-pill" style={bg(t.blue)} />
          <span className="h-ay-4 w-ay-14 rounded-ay-pill" style={bg(t.warn)} />
          <span className="h-ay-4 w-ay-14 rounded-ay-pill" style={bg(t.red)} />
        </span>
      </span>
    </span>
  );
}

function ThemeCard({
  id,
  selected,
  mobile,
  onSelect,
}: {
  id: ThemeId;
  selected: boolean;
  mobile: boolean;
  onSelect: (id: ThemeId) => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={() => onSelect(id)}
      className={cn(
        "flex w-full flex-col overflow-hidden border-2 bg-ay-p p-ay-0 text-left font-sans transition-colors duration-ay-dim ease-ay motion-reduce:transition-none",
        "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a",
        mobile ? "rounded-ay-12" : "rounded-ay-16",
        selected ? "border-ay-a" : "border-ay-b hover:border-ay-b2",
      )}
    >
      <Preview id={id} mobile={mobile} />
      <span className={cn("flex items-center gap-ay-8", mobile ? "px-ay-10 py-ay-8" : "px-ay-14 py-ay-12")}>
        <span className="min-w-0 flex-1 truncate text-ay-base font-semibold text-ay-t">{THEMES[id].name}</span>
        {selected ? (
          <span className="font-mono text-ay-xs text-ay-a">{mobile ? "●" : "● active"}</span>
        ) : null}
      </span>
    </button>
  );
}

function Group({
  label,
  ids,
  themeId,
  mobile,
  onSelect,
}: {
  label: "Dark" | "Light";
  ids: readonly ThemeId[];
  themeId: ThemeId;
  mobile: boolean;
  onSelect: (id: ThemeId) => void;
}) {
  const headingId = `theme-group-${label.toLowerCase()}`;
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-ay-10">
      <h3 id={headingId} className="m-ay-0 font-normal">
        <PanelLabel>{`${label.toUpperCase()} (${ids.length})`}</PanelLabel>
      </h3>
      <ul
        className={cn(
          "m-ay-0 grid list-none p-ay-0",
          mobile ? "grid-cols-2 gap-ay-10" : "grid-cols-4 gap-ay-16",
        )}
      >
        {ids.map((id) => (
          <li key={id} className="min-w-0">
            <ThemeCard id={id} selected={id === themeId} mobile={mobile} onSelect={onSelect} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Theme grid grouped dark and light (AC-07). Picking applies immediately: no live preview (D-02). */
export function ThemePicker({
  themeId,
  mobile,
  onSelect,
}: {
  themeId: ThemeId;
  mobile: boolean;
  onSelect: (id: ThemeId) => void;
}) {
  return (
    <div className="flex flex-col gap-ay-20">
      <Group label="Dark" ids={DARK_IDS} themeId={themeId} mobile={mobile} onSelect={onSelect} />
      <Group label="Light" ids={LIGHT_IDS} themeId={themeId} mobile={mobile} onSelect={onSelect} />
    </div>
  );
}
