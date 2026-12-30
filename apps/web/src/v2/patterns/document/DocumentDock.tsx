import { cva } from "class-variance-authority";
import { useRef, useState, type KeyboardEvent } from "react";

import { PixelIcon } from "@v2/assets";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import type { DocumentDockAction, DocumentLayout } from "./types";

// Floating dock of the Document (ALY-70.1, AC-03, BR-07, D-06). Internal, rendered by Document.
// Prototype KB-Note / P-Spec (desktop): toolbar "Panels" absolute at bottom 22, centered, gap 4, padding 5,
// radius 999, r background, b2 border, shadow 0 16px 40px; items h34, 0 14 padding, gap 8, radius 999, 13px,
// active = a background, ai text, 600; idle = transparent, t2 text; count mono 11 at opacity .75; hover
// brightness 1.12, active scale .97. KB-Mobile-Note / PM-Spec (mobile): bottom 30, nowrap, shadow
// 0 14px 34px, items h44, padding 0 16 (active) / 0 12 (idle).
// Normalized: padding 5 -> 6; P-Spec item padding 13 / gap 7 -> 14 / 8; shadows -> menu (desktop) and float
// (mobile) recipes; hover brightness -> opacity-90 on the accent item and t text on idle items, active
// scale .97 -> scale-95 (the Button normalization).
// Keyboard (WAI-ARIA toolbar): one tab stop; ArrowLeft/ArrowRight move (wrapping), Home/End jump; disabled
// actions are skipped. The dock sits outside the Document's scroll region, so it stays put while the
// content scrolls.

/** PixelIcon sizes of a dock action icon (no prototype glyph: the 13px label size, 16 for the 44 item). */
const DOCK_ICON_SIZE = { desktop: 14, mobile: 16 } as const;

// max-w-full + overflow-x-auto: more actions than the width scrolls inside the pill instead of leaving the
// screen (the 6 padding keeps the items' focus rings unclipped); no visual change at the prototype counts.
// bg-ay-r is an opaque theme token (ALY-175 BR-03): content scrolling behind the pill never shows through. The
// body clearance (`dock-clear`, 120) is above the tallest dock (mobile: offset 30 + item 44 + padding 12 = 86,
// one nowrap row), so the dock never covers the last block and needs no measured padding.
// z-10 (prototype z 8 on P-Spec, 5 on KB-Mobile-Note, none on KB-Note): above the Document's isolated
// scroller, so sticky bars inside the body never cover the dock.
const dock = cva(
  "absolute left-1/2 z-10 flex max-w-full -translate-x-1/2 items-center gap-ay-4 overflow-x-auto hide-scrollbar whitespace-nowrap rounded-ay-pill border border-ay-b2 bg-ay-r p-ay-6 text-ay-md",
  {
    variants: {
      layout: {
        desktop: "bottom-ay-dock-offset shadow-ay-menu",
        mobile: "bottom-ay-dock-offset-mobile shadow-ay-float",
      },
    },
  },
);

const item = cva(
  [
    "inline-flex items-center gap-ay-8 rounded-ay-pill font-sans text-ay-md",
    "transition-transform duration-ay-pop ease-ay active:scale-95 motion-reduce:transition-none",
    "disabled:cursor-not-allowed disabled:opacity-50",
    FOCUS_RING,
  ],
  {
    variants: {
      layout: { desktop: "h-ay-dock-item px-ay-14", mobile: "h-ay-dock-item-mobile" },
      state: {
        on: "bg-ay-a font-semibold text-ay-ai enabled:hover:opacity-90",
        off: "bg-transparent text-ay-t2 enabled:hover:text-ay-t",
      },
    },
    compoundVariants: [
      { layout: "mobile", state: "on", className: "px-ay-16" },
      { layout: "mobile", state: "off", className: "px-ay-12" },
    ],
  },
);

export interface DocumentDockProps {
  actions: readonly DocumentDockAction[];
  /** Accessible name of the toolbar. */
  label: string;
  layout: DocumentLayout;
  className?: string;
}

/** Index of the action a roving-focus key moves to, or undefined for any other key. */
function targetIndex(key: string, index: number, last: number): number | undefined {
  switch (key) {
    case "ArrowRight":
      return index >= last ? 0 : index + 1;
    case "ArrowLeft":
      return index <= 0 ? last : index - 1;
    case "Home":
      return 0;
    case "End":
      return last;
    default:
      return undefined;
  }
}

export function DocumentDock({ actions, label, layout, className }: DocumentDockProps) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const enabled = actions.filter((action) => !action.disabled);
  // The tab stop: the last focused action while it is still enabled, else the first enabled one.
  const tabStop = enabled.find((action) => action.id === focusedId) ?? enabled[0];

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, id: string) => {
    const next = targetIndex(
      event.key,
      enabled.findIndex((action) => action.id === id),
      enabled.length - 1,
    );
    if (next === undefined) return;
    event.preventDefault();
    const target = enabled[next];
    setFocusedId(target.id);
    buttons.current.get(target.id)?.focus();
  };

  return (
    <div role="toolbar" data-part="dock" aria-label={label} aria-orientation="horizontal" className={cn(dock({ layout }), className)}>
      {actions.map((action) => (
        <button
          key={action.id}
          ref={(node) => {
            if (node) buttons.current.set(action.id, node);
            else buttons.current.delete(action.id);
          }}
          type="button"
          tabIndex={action.id === tabStop?.id ? 0 : -1}
          disabled={action.disabled}
          aria-pressed={action.active}
          aria-label={action.count === undefined ? undefined : `${action.label} ${action.count}`}
          onFocus={() => setFocusedId(action.id)}
          onClick={action.onSelect}
          onKeyDown={(event) => onKeyDown(event, action.id)}
          className={item({ layout, state: action.active ? "on" : "off" })}
        >
          {action.icon ? <PixelIcon name={action.icon} size={DOCK_ICON_SIZE[layout]} /> : null}
          <span>{action.label}</span>
          {action.count === undefined ? null : <span className="font-mono text-ay-xs opacity-75">{action.count}</span>}
        </button>
      ))}
    </div>
  );
}
